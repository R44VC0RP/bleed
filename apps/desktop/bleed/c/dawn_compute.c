// Flat C99/C11 bridge over Dawn (webgpu.h) for Bleed's pure-Blood WebGPU
// compute neural segmentation engine (ml.blood / ml_birefnet.blood).
#include "dawn_compute.h"

#include <stdio.h>
#include <string.h>

#include <webgpu/webgpu.h>

#define CMP_H(p) ((uint64_t)(uintptr_t)(p))
#define CMP_P(T, h) ((T)(uintptr_t)(h))

typedef struct CmpErrBuf {
    int    has_err;
    char   buf[2048];
    size_t len;
} CmpErrBuf;

static int cmp_wait_future(WGPUInstance inst, WGPUDevice dev, WGPUFuture f) {
    if (!inst || f.id == 0) return 0;
    WGPUFutureWaitInfo info;
    memset(&info, 0, sizeof(info));
    info.future = f;
    /* Up to 12 * 5s = 60s for timed waits (matches editor segmentation timeout). */
    for (int iter = 0; iter < 12 && !info.completed; iter++) {
        WGPUWaitStatus st = wgpuInstanceWaitAny(inst, 1, &info, 5000000000uLL);
        if (st == WGPUWaitStatus_Success) break;
        if (st == WGPUWaitStatus_TimedOut) {
            if (dev) wgpuDeviceTick(dev);
            wgpuInstanceProcessEvents(inst);
            continue;
        }
        /* Fallback for a shared WGPUInstance created without TimedWaitAny. */
        if (iter == 0 && st == WGPUWaitStatus_Error) {
            for (int p = 0; p < 600000 && !info.completed; p++) {
                if (dev) wgpuDeviceTick(dev);
                wgpuInstanceProcessEvents(inst);
                WGPUWaitStatus pst = wgpuInstanceWaitAny(inst, 1, &info, 0);
                if (pst == WGPUWaitStatus_Success) break;
                if (pst == WGPUWaitStatus_Error) return 0;
            }
            break;
        }
        return 0;
    }
    return info.completed ? 1 : 0;
}

static void cmp_on_mapped(WGPUMapAsyncStatus status, WGPUStringView msg, void *u1, void *u2) {
    (void)u2;
    if (status != WGPUMapAsyncStatus_Success) {
        fprintf(stderr, "bleed-ml: buffer map failed (%d): %.*s\n",
                (int)status, (int)msg.length, msg.data ? msg.data : "");
    }
    *(uint32_t *)u1 = (status == WGPUMapAsyncStatus_Success) ? 1u : 0u;
}

static void cmp_on_work_done(WGPUQueueWorkDoneStatus status, WGPUStringView msg, void *u1, void *u2) {
    (void)msg;
    (void)u2;
    *(uint32_t *)u1 = (status == WGPUQueueWorkDoneStatus_Success) ? 1u : 0u;
}

static void cmp_on_pop_scope(WGPUPopErrorScopeStatus st, WGPUErrorType type,
                             WGPUStringView msg, void *u1, void *u2) {
    (void)u2;
    CmpErrBuf *eb = (CmpErrBuf *)u1;
    if (st != WGPUPopErrorScopeStatus_Success || type != WGPUErrorType_NoError) {
        eb->has_err = 1;
        if (eb->len == 0 && msg.data && msg.length > 0) {
            size_t n = msg.length < sizeof(eb->buf) - 1 ? msg.length : sizeof(eb->buf) - 1;
            memcpy(eb->buf, msg.data, n);
            eb->buf[n] = '\0';
            eb->len = n;
        }
    }
}

static void cmp_on_comp_info(WGPUCompilationInfoRequestStatus st,
                             const WGPUCompilationInfo *info, void *u1, void *u2) {
    (void)u2;
    CmpErrBuf *eb = (CmpErrBuf *)u1;
    if (st != WGPUCompilationInfoRequestStatus_Success || !info) return;
    int shown = 0;
    for (size_t i = 0; i < info->messageCount && shown < 4; i++) {
        const WGPUCompilationMessage *m = &info->messages[i];
        if (m->type != WGPUCompilationMessageType_Error) continue;
        eb->has_err = 1;
        size_t rem = sizeof(eb->buf) - 1 - eb->len;
        if (rem < 16) break;
        int w = snprintf(eb->buf + eb->len, rem + 1, "%s%llu:%llu: %.*s",
                         shown > 0 ? " | " : "",
                         (unsigned long long)m->lineNum,
                         (unsigned long long)m->linePos,
                         (int)m->message.length,
                         m->message.data ? m->message.data : "");
        if (w > 0) {
            size_t add = (size_t)w < rem ? (size_t)w : rem;
            eb->len += add;
        }
        shown++;
    }
}

static void cmp_copy_err(const CmpErrBuf *primary, const CmpErrBuf *fallback,
                         uint8_t *out, size_t cap, uint32_t *len_out) {
    const CmpErrBuf *src = (primary && primary->len > 0) ? primary : fallback;
    if (!src || src->len == 0) {
        if (len_out) *len_out = 0u;
        return;
    }
    size_t n = (out && cap > 0) ? (src->len < cap ? src->len : cap) : 0;
    if (n > 0) memcpy(out, src->buf, n);
    if (len_out) *len_out = (uint32_t)n;
}

uint32_t bd_dawn_cmp_limits(
    uint64_t dev,
    uint64_t *max_buf_out,
    uint64_t *max_storage_out,
    uint32_t *min_ubo_align_out,
    uint32_t *max_wg_storage_out,
    uint32_t *max_storage_per_stage_out) {
    if (max_buf_out) *max_buf_out = 0u;
    if (max_storage_out) *max_storage_out = 0u;
    if (min_ubo_align_out) *min_ubo_align_out = 256u;
    if (max_wg_storage_out) *max_wg_storage_out = 0u;
    if (max_storage_per_stage_out) *max_storage_per_stage_out = 0u;
    if (!dev) return 0u;
    WGPULimits lim = WGPU_LIMITS_INIT;
    if (wgpuDeviceGetLimits(CMP_P(WGPUDevice, dev), &lim) != WGPUStatus_Success) {
        return 0u;
    }
    if (max_buf_out) *max_buf_out = lim.maxBufferSize;
    if (max_storage_out) *max_storage_out = lim.maxStorageBufferBindingSize;
    if (min_ubo_align_out) {
        *min_ubo_align_out = lim.minUniformBufferOffsetAlignment
            ? lim.minUniformBufferOffsetAlignment
            : 256u;
    }
    if (max_wg_storage_out) *max_wg_storage_out = lim.maxComputeWorkgroupStorageSize;
    if (max_storage_per_stage_out) *max_storage_per_stage_out = lim.maxStorageBuffersPerShaderStage;
    return 1u;
}

uint64_t bd_dawn_cmp_buf_create(uint64_t dev, uint64_t size, uint32_t usage) {
    if (!dev || size == 0u || size > (UINT64_MAX - 3uLL)) return 0u;
    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = (size + 3uLL) & ~3uLL;
    bd.usage = (WGPUBufferUsage)usage;
    return CMP_H(wgpuDeviceCreateBuffer(CMP_P(WGPUDevice, dev), &bd));
}

void bd_dawn_cmp_buf_write(uint64_t queue, uint64_t buf, uint64_t offset,
                           const uint8_t *data, size_t len) {
    if (!queue || !buf || !data || len == 0u || (offset & 3uLL) != 0u) return;
    WGPUQueue q = CMP_P(WGPUQueue, queue);
    WGPUBuffer b = CMP_P(WGPUBuffer, buf);
    size_t aligned = len & ~(size_t)3u;
    if (aligned > 0u) {
        wgpuQueueWriteBuffer(q, b, offset, data, aligned);
    }
    if (aligned < len) {
        uint8_t tail[4] = { 0, 0, 0, 0 };
        memcpy(tail, data + aligned, len - aligned);
        wgpuQueueWriteBuffer(q, b, offset + (uint64_t)aligned, tail, 4u);
    }
}

void bd_dawn_cmp_buf_release(uint64_t buf) {
    if (buf) wgpuBufferRelease(CMP_P(WGPUBuffer, buf));
}

void bd_dawn_cmp_buf_destroy(uint64_t buf) {
    if (!buf) return;
    WGPUBuffer b = CMP_P(WGPUBuffer, buf);
    wgpuBufferDestroy(b);
    wgpuBufferRelease(b);
}

uint32_t bd_dawn_cmp_buf_read_sync(uint64_t inst, uint64_t dev, uint64_t buf,
                                   uint8_t *out, size_t out_len) {
    if (!inst || !buf || !out || out_len == 0u) return 0u;
    if (out_len > (SIZE_MAX - 3u)) return 0u;
    WGPUInstance wi = CMP_P(WGPUInstance, inst);
    WGPUDevice wd = CMP_P(WGPUDevice, dev);
    WGPUBuffer b = CMP_P(WGPUBuffer, buf);
    uint64_t bsz = wgpuBufferGetSize(b);
    size_t map_len = (out_len + 3u) & ~(size_t)3u;
    if ((uint64_t)map_len > bsz) return 0u;

    uint32_t ok = 0u;
    WGPUBufferMapCallbackInfo cb;
    memset(&cb, 0, sizeof(cb));
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = cmp_on_mapped;
    cb.userdata1 = &ok;
    if (!cmp_wait_future(wi, wd, wgpuBufferMapAsync(b, WGPUMapMode_Read, 0u, map_len, cb)) || !ok) {
        return 0u;
    }
    const void *ptr = wgpuBufferGetConstMappedRange(b, 0u, map_len);
    if (!ptr) {
        wgpuBufferUnmap(b);
        return 0u;
    }
    memcpy(out, ptr, out_len);
    wgpuBufferUnmap(b);
    wgpuInstanceProcessEvents(wi);
    return 1u;
}

void bd_dawn_cmp_push_val_scope(uint64_t dev) {
    if (dev) wgpuDevicePushErrorScope(CMP_P(WGPUDevice, dev), WGPUErrorFilter_Validation);
}

uint32_t bd_dawn_cmp_pop_val_scope(uint64_t inst, uint64_t dev,
                                   uint8_t *err_out, size_t err_cap,
                                   uint32_t *err_len_out) {
    if (err_len_out) *err_len_out = 0u;
    if (!inst || !dev) return 0u;
    WGPUInstance wi = CMP_P(WGPUInstance, inst);
    WGPUDevice wd = CMP_P(WGPUDevice, dev);
    CmpErrBuf eb;
    memset(&eb, 0, sizeof(eb));
    WGPUPopErrorScopeCallbackInfo cb;
    memset(&cb, 0, sizeof(cb));
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = cmp_on_pop_scope;
    cb.userdata1 = &eb;
    if (!cmp_wait_future(wi, wd, wgpuDevicePopErrorScope(wd, cb))) {
        return 0u;
    }
    if (eb.has_err) {
        cmp_copy_err(&eb, NULL, err_out, err_cap, err_len_out);
        return 0u;
    }
    return 1u;
}

uint64_t bd_dawn_cmp_shader_create(uint64_t inst, uint64_t dev,
                                   const uint8_t *wgsl, size_t len,
                                   uint8_t *err_out, size_t err_cap,
                                   uint32_t *err_len_out) {
    if (err_len_out) *err_len_out = 0u;
    if (!inst || !dev || !wgsl || len == 0u) return 0u;
    WGPUInstance wi = CMP_P(WGPUInstance, inst);
    WGPUDevice wd = CMP_P(WGPUDevice, dev);

    wgpuDevicePushErrorScope(wd, WGPUErrorFilter_Validation);
    WGPUShaderSourceWGSL src = WGPU_SHADER_SOURCE_WGSL_INIT;
    src.code.data = (const char *)wgsl;
    src.code.length = len;
    WGPUShaderModuleDescriptor md = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    md.nextInChain = &src.chain;
    WGPUShaderModule mod = wgpuDeviceCreateShaderModule(wd, &md);

    CmpErrBuf scope_err;
    CmpErrBuf info_err;
    memset(&scope_err, 0, sizeof(scope_err));
    memset(&info_err, 0, sizeof(info_err));
    WGPUPopErrorScopeCallbackInfo pcb;
    memset(&pcb, 0, sizeof(pcb));
    pcb.mode = WGPUCallbackMode_WaitAnyOnly;
    pcb.callback = cmp_on_pop_scope;
    pcb.userdata1 = &scope_err;
    int popped = cmp_wait_future(wi, wd, wgpuDevicePopErrorScope(wd, pcb));
    if (mod && (!popped || scope_err.has_err)) {
        WGPUCompilationInfoCallbackInfo icb;
        memset(&icb, 0, sizeof(icb));
        icb.mode = WGPUCallbackMode_WaitAnyOnly;
        icb.callback = cmp_on_comp_info;
        icb.userdata1 = &info_err;
        (void)cmp_wait_future(wi, wd, wgpuShaderModuleGetCompilationInfo(mod, icb));
    }
    if (!mod || !popped || scope_err.has_err || info_err.has_err) {
        cmp_copy_err(&info_err, &scope_err, err_out, err_cap, err_len_out);
        if (mod) wgpuShaderModuleRelease(mod);
        return 0u;
    }
    return CMP_H(mod);
}

void bd_dawn_cmp_shader_release(uint64_t mod) {
    if (mod) wgpuShaderModuleRelease(CMP_P(WGPUShaderModule, mod));
}

uint64_t bd_dawn_cmp_pipeline_create(uint64_t inst, uint64_t dev, uint64_t mod,
                                     const uint8_t *entry, size_t entry_len,
                                     uint8_t *err_out, size_t err_cap,
                                     uint32_t *err_len_out) {
    if (err_len_out) *err_len_out = 0u;
    if (!inst || !dev || !mod || !entry || entry_len == 0u) return 0u;
    WGPUInstance wi = CMP_P(WGPUInstance, inst);
    WGPUDevice wd = CMP_P(WGPUDevice, dev);

    wgpuDevicePushErrorScope(wd, WGPUErrorFilter_Validation);
    WGPUComputePipelineDescriptor pd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    pd.layout = NULL; /* auto layout */
    pd.compute.module = CMP_P(WGPUShaderModule, mod);
    pd.compute.entryPoint.data = (const char *)entry;
    pd.compute.entryPoint.length = entry_len;
    WGPUComputePipeline pipe = wgpuDeviceCreateComputePipeline(wd, &pd);

    CmpErrBuf scope_err;
    memset(&scope_err, 0, sizeof(scope_err));
    WGPUPopErrorScopeCallbackInfo pcb;
    memset(&pcb, 0, sizeof(pcb));
    pcb.mode = WGPUCallbackMode_WaitAnyOnly;
    pcb.callback = cmp_on_pop_scope;
    pcb.userdata1 = &scope_err;
    int popped = cmp_wait_future(wi, wd, wgpuDevicePopErrorScope(wd, pcb));
    if (!pipe || !popped || scope_err.has_err) {
        cmp_copy_err(&scope_err, NULL, err_out, err_cap, err_len_out);
        if (pipe) wgpuComputePipelineRelease(pipe);
        return 0u;
    }
    return CMP_H(pipe);
}

uint64_t bd_dawn_cmp_pipeline_bgl(uint64_t pipe, uint32_t group_idx) {
    if (!pipe) return 0u;
    return CMP_H(wgpuComputePipelineGetBindGroupLayout(CMP_P(WGPUComputePipeline, pipe), group_idx));
}

void bd_dawn_cmp_pipeline_release(uint64_t pipe) {
    if (pipe) wgpuComputePipelineRelease(CMP_P(WGPUComputePipeline, pipe));
}

void bd_dawn_cmp_bgl_release(uint64_t bgl) {
    if (bgl) wgpuBindGroupLayoutRelease(CMP_P(WGPUBindGroupLayout, bgl));
}

uint64_t bd_dawn_cmp_bg_create(uint64_t dev, uint64_t bgl,
                               uint64_t ubo_buf, uint64_t ubo_off, uint64_t ubo_size,
                               uint32_t storage_count,
                               uint64_t b1, uint64_t b2, uint64_t b3, uint64_t b4,
                               uint64_t b5, uint64_t b6, uint64_t b7) {
    if (!dev || !bgl || !ubo_buf || ubo_size == 0u || storage_count > 7u) return 0u;
    uint64_t sbufs[7] = { b1, b2, b3, b4, b5, b6, b7 };
    WGPUBindGroupEntry entries[8];
    memset(entries, 0, sizeof(entries));

    entries[0].binding = 0u;
    entries[0].buffer = CMP_P(WGPUBuffer, ubo_buf);
    entries[0].offset = ubo_off;
    entries[0].size = ubo_size;

    for (uint32_t i = 0u; i < storage_count; i++) {
        if (!sbufs[i]) return 0u;
        WGPUBuffer sb = CMP_P(WGPUBuffer, sbufs[i]);
        entries[i + 1u].binding = i + 1u;
        entries[i + 1u].buffer = sb;
        entries[i + 1u].offset = 0u;
        entries[i + 1u].size = wgpuBufferGetSize(sb);
    }

    WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    d.layout = CMP_P(WGPUBindGroupLayout, bgl);
    d.entryCount = (size_t)(storage_count + 1u);
    d.entries = entries;
    return CMP_H(wgpuDeviceCreateBindGroup(CMP_P(WGPUDevice, dev), &d));
}

void bd_dawn_cmp_bg_release(uint64_t bg) {
    if (bg) wgpuBindGroupRelease(CMP_P(WGPUBindGroup, bg));
}

uint64_t bd_dawn_cmp_enc_create(uint64_t dev) {
    if (!dev) return 0u;
    return CMP_H(wgpuDeviceCreateCommandEncoder(CMP_P(WGPUDevice, dev), NULL));
}

void bd_dawn_cmp_enc_copy_buf(uint64_t enc,
                              uint64_t src, uint64_t src_off,
                              uint64_t dst, uint64_t dst_off,
                              uint64_t size) {
    if (!enc || !src || !dst || size == 0u) return;
    wgpuCommandEncoderCopyBufferToBuffer(
        CMP_P(WGPUCommandEncoder, enc),
        CMP_P(WGPUBuffer, src), src_off,
        CMP_P(WGPUBuffer, dst), dst_off,
        size);
}

void bd_dawn_cmp_enc_submit(uint64_t queue, uint64_t enc) {
    if (!enc) return;
    WGPUCommandEncoder e = CMP_P(WGPUCommandEncoder, enc);
    if (queue) {
        WGPUCommandBuffer cb = wgpuCommandEncoderFinish(e, NULL);
        if (cb) {
            wgpuQueueSubmit(CMP_P(WGPUQueue, queue), 1u, &cb);
            wgpuCommandBufferRelease(cb);
        }
    }
    wgpuCommandEncoderRelease(e);
}

void bd_dawn_cmp_enc_discard(uint64_t enc) {
    if (enc) wgpuCommandEncoderRelease(CMP_P(WGPUCommandEncoder, enc));
}

uint64_t bd_dawn_cmp_pass_begin(uint64_t enc) {
    if (!enc) return 0u;
    WGPUComputePassDescriptor pd = WGPU_COMPUTE_PASS_DESCRIPTOR_INIT;
    return CMP_H(wgpuCommandEncoderBeginComputePass(CMP_P(WGPUCommandEncoder, enc), &pd));
}

void bd_dawn_cmp_pass_set_pipeline(uint64_t pass, uint64_t pipe) {
    if (!pass || !pipe) return;
    wgpuComputePassEncoderSetPipeline(
        CMP_P(WGPUComputePassEncoder, pass),
        CMP_P(WGPUComputePipeline, pipe));
}

void bd_dawn_cmp_pass_set_bg(uint64_t pass, uint32_t group_idx, uint64_t bg) {
    if (!pass || !bg) return;
    wgpuComputePassEncoderSetBindGroup(
        CMP_P(WGPUComputePassEncoder, pass),
        group_idx,
        CMP_P(WGPUBindGroup, bg),
        0u,
        NULL);
}

void bd_dawn_cmp_pass_dispatch(uint64_t pass, uint32_t gx, uint32_t gy, uint32_t gz) {
    if (!pass || gx == 0u || gy == 0u || gz == 0u) return;
    wgpuComputePassEncoderDispatchWorkgroups(CMP_P(WGPUComputePassEncoder, pass), gx, gy, gz);
}

void bd_dawn_cmp_pass_end(uint64_t pass) {
    if (!pass) return;
    WGPUComputePassEncoder p = CMP_P(WGPUComputePassEncoder, pass);
    wgpuComputePassEncoderEnd(p);
    wgpuComputePassEncoderRelease(p);
}

static void cmp_set_err_lit(const char *msg, uint8_t *out, size_t cap, uint32_t *len_out) {
    if (!msg) {
        if (len_out) *len_out = 0u;
        return;
    }
    size_t slen = strlen(msg);
    size_t n = (out && cap > 0u) ? (slen < cap ? slen : cap) : 0u;
    if (n > 0u) memcpy(out, msg, n);
    if (len_out) *len_out = (uint32_t)n;
}

static WGPUTextureViewDimension cmp_map_view_dim(uint8_t dim) {
    switch (dim) {
        case 0u: return WGPUTextureViewDimension_2D;
        case 1u: return WGPUTextureViewDimension_3D;
        case 2u: return WGPUTextureViewDimension_2DArray;
        default: return WGPUTextureViewDimension_Undefined;
    }
}

static WGPUTextureSampleType cmp_map_sample_type(uint8_t st) {
    switch (st) {
        case 0u: return WGPUTextureSampleType_Float;
        case 1u: return WGPUTextureSampleType_UnfilterableFloat;
        case 2u: return WGPUTextureSampleType_Uint;
        case 3u: return WGPUTextureSampleType_Sint;
        case 4u: return WGPUTextureSampleType_Depth;
        default: return WGPUTextureSampleType_Undefined;
    }
}

static WGPUSamplerBindingType cmp_map_sampler_type(uint8_t st) {
    switch (st) {
        case 0u: return WGPUSamplerBindingType_Filtering;
        case 1u: return WGPUSamplerBindingType_NonFiltering;
        case 2u: return WGPUSamplerBindingType_Comparison;
        default: return WGPUSamplerBindingType_Undefined;
    }
}

// Maps BDGP v2 TEX_FMT_* (0..15) for STORAGE_TEX bindings (rejects RGBA8_RT=2 and DEPTH24PLUS=15).
static WGPUTextureFormat cmp_map_storage_fmt(uint8_t fmt, int has_tier1, int *out_rw) {
    *out_rw = 0;
    switch (fmt) {
        case 0u:  return WGPUTextureFormat_RGBA8Unorm;
        case 1u:  return has_tier1 ? WGPUTextureFormat_R8Unorm : WGPUTextureFormat_Undefined;
        case 3u:  return WGPUTextureFormat_RGBA16Float;
        case 4u:  return WGPUTextureFormat_RGBA32Float;
        case 5u:  return has_tier1 ? WGPUTextureFormat_R16Float : WGPUTextureFormat_Undefined;
        case 6u:  return has_tier1 ? WGPUTextureFormat_R16Uint : WGPUTextureFormat_Undefined;
        case 7u:  return WGPUTextureFormat_RGBA16Uint;
        case 8u:  *out_rw = 1; return WGPUTextureFormat_R32Float;
        case 9u:  return has_tier1 ? WGPUTextureFormat_RG11B10Ufloat : WGPUTextureFormat_Undefined;
        case 10u: *out_rw = 1; return WGPUTextureFormat_R32Uint;
        case 11u: return has_tier1 ? WGPUTextureFormat_RG16Float : WGPUTextureFormat_Undefined;
        case 12u: return has_tier1 ? WGPUTextureFormat_RG16Sint : WGPUTextureFormat_Undefined;
        case 13u: return WGPUTextureFormat_RG32Float;
        case 14u: return has_tier1 ? WGPUTextureFormat_RGBA16Unorm : WGPUTextureFormat_Undefined;
        default:  return WGPUTextureFormat_Undefined;
    }
}

static uint32_t cmp_load_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint64_t cmp_load_u64_le(const uint8_t *p) {
    return (uint64_t)cmp_load_u32_le(p) | ((uint64_t)cmp_load_u32_le(p + 4u) << 32);
}

uint64_t bd_dawn_cmp_bgl_create(uint64_t inst, uint64_t dev,
                                const uint8_t *entries, size_t entries_len,
                                uint8_t *err_out, size_t err_cap,
                                uint32_t *err_len_out) {
    if (err_len_out) *err_len_out = 0u;
    if (!dev || (entries_len % 5u) != 0u || (entries_len > 0u && !entries)) {
        cmp_set_err_lit("invalid compute layout entry buffer", err_out, err_cap, err_len_out);
        return 0u;
    }
    size_t count = entries_len / 5u;
    if (count > BD_DAWN_CMP_MAX_BINDINGS) {
        cmp_set_err_lit("compute layout exceeds 16 bindings", err_out, err_cap, err_len_out);
        return 0u;
    }
    WGPUDevice wd = CMP_P(WGPUDevice, dev);
    int has_tier1 = wgpuDeviceHasFeature(wd, WGPUFeatureName_TextureFormatsTier1) ? 1 : 0;

    WGPUBindGroupLayoutEntry ge[BD_DAWN_CMP_MAX_BINDINGS];
    memset(ge, 0, sizeof(ge));
    uint32_t seen[8] = { 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u };

    for (size_t i = 0u; i < count; i++) {
        const uint8_t *r = entries + i * 5u;
        uint8_t binding = r[0];
        uint8_t kind = r[1];
        uint8_t dim = r[2];
        uint8_t sof = r[3];
        uint8_t flags = r[4];

        uint32_t bit = 1u << (binding & 31u);
        if ((seen[binding >> 5] & bit) != 0u) {
            cmp_set_err_lit("duplicate compute layout binding", err_out, err_cap, err_len_out);
            return 0u;
        }
        seen[binding >> 5] |= bit;

        ge[i].binding = (uint32_t)binding;
        ge[i].visibility = WGPUShaderStage_Compute;

        if (kind == BD_DAWN_CMP_KIND_UBO_RING) {
            if ((flags & (uint8_t)~BD_DAWN_CMP_FLAG_DYN_OFFSET) != 0u) {
                cmp_set_err_lit("unknown UBO_RING layout flags", err_out, err_cap, err_len_out);
                return 0u;
            }
            ge[i].buffer.type = WGPUBufferBindingType_Uniform;
            ge[i].buffer.hasDynamicOffset = (flags & BD_DAWN_CMP_FLAG_DYN_OFFSET) ? 1u : 0u;
        } else if (kind == BD_DAWN_CMP_KIND_BUF) {
            const uint8_t allowed = (uint8_t)(BD_DAWN_CMP_FLAG_DYN_OFFSET |
                                              BD_DAWN_CMP_FLAG_READ_ONLY |
                                              BD_DAWN_CMP_FLAG_UNIFORM);
            if ((flags & (uint8_t)~allowed) != 0u ||
                ((flags & BD_DAWN_CMP_FLAG_UNIFORM) && (flags & BD_DAWN_CMP_FLAG_READ_ONLY))) {
                cmp_set_err_lit("invalid BUF layout flags", err_out, err_cap, err_len_out);
                return 0u;
            }
            ge[i].buffer.type = (flags & BD_DAWN_CMP_FLAG_UNIFORM)
                ? WGPUBufferBindingType_Uniform
                : (flags & BD_DAWN_CMP_FLAG_READ_ONLY)
                    ? WGPUBufferBindingType_ReadOnlyStorage
                    : WGPUBufferBindingType_Storage;
            ge[i].buffer.hasDynamicOffset = (flags & BD_DAWN_CMP_FLAG_DYN_OFFSET) ? 1u : 0u;
        } else if (kind == BD_DAWN_CMP_KIND_TEX_VIEW) {
            if ((flags & (uint8_t)~BD_DAWN_CMP_FLAG_MULTISAMPLED) != 0u) {
                cmp_set_err_lit("unknown TEX_VIEW layout flags", err_out, err_cap, err_len_out);
                return 0u;
            }
            WGPUTextureViewDimension vd = cmp_map_view_dim(dim);
            WGPUTextureSampleType st = cmp_map_sample_type(sof);
            if (vd == WGPUTextureViewDimension_Undefined || st == WGPUTextureSampleType_Undefined) {
                cmp_set_err_lit("invalid TEX_VIEW dim or sample type", err_out, err_cap, err_len_out);
                return 0u;
            }
            if ((flags & BD_DAWN_CMP_FLAG_MULTISAMPLED) &&
                (vd != WGPUTextureViewDimension_2D || st == WGPUTextureSampleType_Float)) {
                cmp_set_err_lit("invalid multisampled TEX_VIEW layout", err_out, err_cap, err_len_out);
                return 0u;
            }
            ge[i].texture.sampleType = st;
            ge[i].texture.viewDimension = vd;
            ge[i].texture.multisampled = (flags & BD_DAWN_CMP_FLAG_MULTISAMPLED) ? 1u : 0u;
        } else if (kind == BD_DAWN_CMP_KIND_STORAGE_TEX) {
            const uint8_t rw_mask = (uint8_t)(BD_DAWN_CMP_FLAG_READ_ONLY | BD_DAWN_CMP_FLAG_READ_WRITE);
            if ((flags & (uint8_t)~rw_mask) != 0u || (flags & rw_mask) == rw_mask) {
                cmp_set_err_lit("invalid STORAGE_TEX layout flags", err_out, err_cap, err_len_out);
                return 0u;
            }
            WGPUTextureViewDimension vd = cmp_map_view_dim(dim);
            int can_rw = 0;
            WGPUTextureFormat wf = cmp_map_storage_fmt(sof, has_tier1, &can_rw);
            if (vd == WGPUTextureViewDimension_Undefined || wf == WGPUTextureFormat_Undefined) {
                cmp_set_err_lit("unsupported STORAGE_TEX dim or format", err_out, err_cap, err_len_out);
                return 0u;
            }
            WGPUStorageTextureAccess acc = WGPUStorageTextureAccess_WriteOnly;
            if (flags & BD_DAWN_CMP_FLAG_READ_WRITE) {
                if (!can_rw) {
                    cmp_set_err_lit("STORAGE_TEX format does not support read-write", err_out, err_cap, err_len_out);
                    return 0u;
                }
                acc = WGPUStorageTextureAccess_ReadWrite;
            } else if (flags & BD_DAWN_CMP_FLAG_READ_ONLY) {
                acc = WGPUStorageTextureAccess_ReadOnly;
            }
            ge[i].storageTexture.access = acc;
            ge[i].storageTexture.format = wf;
            ge[i].storageTexture.viewDimension = vd;
        } else if (kind == BD_DAWN_CMP_KIND_SAMPLER) {
            if (flags != 0u) {
                cmp_set_err_lit("unknown SAMPLER layout flags", err_out, err_cap, err_len_out);
                return 0u;
            }
            WGPUSamplerBindingType st = cmp_map_sampler_type(sof);
            if (st == WGPUSamplerBindingType_Undefined) {
                cmp_set_err_lit("invalid SAMPLER binding type", err_out, err_cap, err_len_out);
                return 0u;
            }
            ge[i].sampler.type = st;
        } else {
            cmp_set_err_lit("unknown compute layout binding kind", err_out, err_cap, err_len_out);
            return 0u;
        }
    }

    WGPUInstance wi = CMP_P(WGPUInstance, inst);
    if (wi) wgpuDevicePushErrorScope(wd, WGPUErrorFilter_Validation);
    WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    d.entryCount = count;
    d.entries = count > 0u ? ge : NULL;
    WGPUBindGroupLayout bgl = wgpuDeviceCreateBindGroupLayout(wd, &d);
    if (wi) {
        CmpErrBuf scope_err;
        memset(&scope_err, 0, sizeof(scope_err));
        WGPUPopErrorScopeCallbackInfo pcb;
        memset(&pcb, 0, sizeof(pcb));
        pcb.mode = WGPUCallbackMode_WaitAnyOnly;
        pcb.callback = cmp_on_pop_scope;
        pcb.userdata1 = &scope_err;
        int popped = cmp_wait_future(wi, wd, wgpuDevicePopErrorScope(wd, pcb));
        if (!bgl || !popped || scope_err.has_err) {
            cmp_copy_err(&scope_err, NULL, err_out, err_cap, err_len_out);
            if (bgl) wgpuBindGroupLayoutRelease(bgl);
            return 0u;
        }
    }
    return CMP_H(bgl);
}

uint64_t bd_dawn_cmp_pipeline_create_ex(uint64_t inst, uint64_t dev,
                                        uint64_t pl, uint64_t mod,
                                        const uint8_t *entry, size_t entry_len,
                                        uint8_t *err_out, size_t err_cap,
                                        uint32_t *err_len_out) {
    if (err_len_out) *err_len_out = 0u;
    if (!inst || !dev || !pl || !mod || !entry || entry_len == 0u) {
        cmp_set_err_lit("explicit compute pipeline requires valid layout, module, and entry",
                        err_out, err_cap, err_len_out);
        return 0u;
    }
    WGPUInstance wi = CMP_P(WGPUInstance, inst);
    WGPUDevice wd = CMP_P(WGPUDevice, dev);

    wgpuDevicePushErrorScope(wd, WGPUErrorFilter_Validation);
    WGPUComputePipelineDescriptor pd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    pd.layout = CMP_P(WGPUPipelineLayout, pl);
    pd.compute.module = CMP_P(WGPUShaderModule, mod);
    pd.compute.entryPoint.data = (const char *)entry;
    pd.compute.entryPoint.length = entry_len;
    WGPUComputePipeline pipe = wgpuDeviceCreateComputePipeline(wd, &pd);

    CmpErrBuf scope_err;
    memset(&scope_err, 0, sizeof(scope_err));
    WGPUPopErrorScopeCallbackInfo pcb;
    memset(&pcb, 0, sizeof(pcb));
    pcb.mode = WGPUCallbackMode_WaitAnyOnly;
    pcb.callback = cmp_on_pop_scope;
    pcb.userdata1 = &scope_err;
    int popped = cmp_wait_future(wi, wd, wgpuDevicePopErrorScope(wd, pcb));
    if (!pipe || !popped || scope_err.has_err) {
        cmp_copy_err(&scope_err, NULL, err_out, err_cap, err_len_out);
        if (pipe) wgpuComputePipelineRelease(pipe);
        return 0u;
    }
    return CMP_H(pipe);
}

uint64_t bd_dawn_cmp_bg_create_ex(uint64_t dev, uint64_t bgl,
                                  const BdDawnBindEntry *entries, uint32_t count) {
    if (!dev || !bgl || count > BD_DAWN_CMP_MAX_BINDINGS || (count > 0u && !entries)) return 0u;
    WGPUBindGroupEntry ge[BD_DAWN_CMP_MAX_BINDINGS];
    memset(ge, 0, sizeof(ge));
    for (uint32_t i = 0u; i < count; i++) {
        const BdDawnBindEntry *in = &entries[i];
        if (!in->handle) return 0u;
        ge[i].binding = in->binding;
        if (in->kind == BD_DAWN_CMP_KIND_UBO_RING || in->kind == BD_DAWN_CMP_KIND_BUF) {
            if (in->size == 0u) return 0u;
            ge[i].buffer = CMP_P(WGPUBuffer, in->handle);
            ge[i].offset = in->offset;
            ge[i].size = in->size;
        } else if (in->kind == BD_DAWN_CMP_KIND_TEX_VIEW || in->kind == BD_DAWN_CMP_KIND_STORAGE_TEX) {
            ge[i].textureView = CMP_P(WGPUTextureView, in->handle);
        } else if (in->kind == BD_DAWN_CMP_KIND_SAMPLER) {
            ge[i].sampler = CMP_P(WGPUSampler, in->handle);
        } else {
            return 0u;
        }
    }
    WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    d.layout = CMP_P(WGPUBindGroupLayout, bgl);
    d.entryCount = (size_t)count;
    d.entries = count > 0u ? ge : NULL;
    return CMP_H(wgpuDeviceCreateBindGroup(CMP_P(WGPUDevice, dev), &d));
}

uint64_t bd_dawn_cmp_bg_create_packed(uint64_t dev, uint64_t bgl,
                                      const uint8_t *packed, size_t packed_len) {
    if ((packed_len % 32u) != 0u || (packed_len > 0u && !packed)) return 0u;
    size_t count = packed_len / 32u;
    if (count > BD_DAWN_CMP_MAX_BINDINGS) return 0u;
    BdDawnBindEntry entries[BD_DAWN_CMP_MAX_BINDINGS];
    for (size_t i = 0u; i < count; i++) {
        const uint8_t *p = packed + i * 32u;
        entries[i].binding = cmp_load_u32_le(p);
        entries[i].kind = cmp_load_u32_le(p + 4u);
        entries[i].handle = cmp_load_u64_le(p + 8u);
        entries[i].offset = cmp_load_u64_le(p + 16u);
        entries[i].size = cmp_load_u64_le(p + 24u);
    }
    return bd_dawn_cmp_bg_create_ex(dev, bgl, count > 0u ? entries : NULL, (uint32_t)count);
}

void bd_dawn_cmp_pass_set_bg_dyn(uint64_t pass, uint32_t group_idx, uint64_t bg,
                                 const uint32_t *dyn_offs, size_t dyn_count) {
    if (!pass || !bg || (dyn_count > 0u && !dyn_offs)) return;
    wgpuComputePassEncoderSetBindGroup(
        CMP_P(WGPUComputePassEncoder, pass),
        group_idx,
        CMP_P(WGPUBindGroup, bg),
        dyn_count,
        dyn_count > 0u ? dyn_offs : NULL);
}

void bd_dawn_cmp_pass_dispatch_indirect(uint64_t pass, uint64_t buf, uint64_t offset) {
    if (!pass || !buf) return;
    wgpuComputePassEncoderDispatchWorkgroupsIndirect(
        CMP_P(WGPUComputePassEncoder, pass),
        CMP_P(WGPUBuffer, buf),
        offset);
}

uint32_t bd_dawn_cmp_wait_idle(uint64_t inst, uint64_t dev, uint64_t queue) {
    if (!inst || !queue) return 0u;
    WGPUInstance wi = CMP_P(WGPUInstance, inst);
    WGPUDevice wd = CMP_P(WGPUDevice, dev);
    uint32_t ok = 0u;
    WGPUQueueWorkDoneCallbackInfo cb;
    memset(&cb, 0, sizeof(cb));
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = cmp_on_work_done;
    cb.userdata1 = &ok;
    if (!cmp_wait_future(wi, wd, wgpuQueueOnSubmittedWorkDone(CMP_P(WGPUQueue, queue), cb))) {
        return 0u;
    }
    wgpuInstanceProcessEvents(wi);
    return ok;
}
