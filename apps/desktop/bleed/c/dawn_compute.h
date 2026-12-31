// Flat C99/C11 ABI bridge over Dawn (webgpu.h) for Bleed's pure-Blood WebGPU
// compute neural segmentation engine (ml.blood / ml_birefnet.blood).
// Reuses the caller's existing WGPUInstance, WGPUDevice, and WGPUQueue handles
// (from DawnHost.{instance,device,queue}) without modifying dawn_shim.{h,c}.
#ifndef BLEED_DAWN_COMPUTE_H
#define BLEED_DAWN_COMPUTE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Queries compute-relevant device limits. Returns 1 on success, 0 on failure.
uint32_t bd_dawn_cmp_limits(
    uint64_t dev,
    uint64_t *max_buf_out,
    uint64_t *max_storage_out,
    uint32_t *min_ubo_align_out,
    uint32_t *max_wg_storage_out,
    uint32_t *max_storage_per_stage_out);

// Buffers (size is rounded up to a multiple of 4 bytes).
uint64_t bd_dawn_cmp_buf_create(uint64_t dev, uint64_t size, uint32_t usage);
void     bd_dawn_cmp_buf_write(uint64_t queue, uint64_t buf, uint64_t offset,
                               const uint8_t *data, size_t len);
void     bd_dawn_cmp_buf_release(uint64_t buf);
void     bd_dawn_cmp_buf_destroy(uint64_t buf);
uint32_t bd_dawn_cmp_buf_read_sync(uint64_t inst, uint64_t dev, uint64_t buf,
                                   uint8_t *out, size_t out_len);

// Validation error scopes (pop returns 1 when no error occurred, 0 on error).
void     bd_dawn_cmp_push_val_scope(uint64_t dev);
uint32_t bd_dawn_cmp_pop_val_scope(uint64_t inst, uint64_t dev,
                                   uint8_t *err_out, size_t err_cap,
                                   uint32_t *err_len_out);

// WGSL shader modules and auto-layout compute pipelines (validated).
uint64_t bd_dawn_cmp_shader_create(uint64_t inst, uint64_t dev,
                                   const uint8_t *wgsl, size_t len,
                                   uint8_t *err_out, size_t err_cap,
                                   uint32_t *err_len_out);
void     bd_dawn_cmp_shader_release(uint64_t mod);

uint64_t bd_dawn_cmp_pipeline_create(uint64_t inst, uint64_t dev, uint64_t mod,
                                     const uint8_t *entry, size_t entry_len,
                                     uint8_t *err_out, size_t err_cap,
                                     uint32_t *err_len_out);
uint64_t bd_dawn_cmp_pipeline_bgl(uint64_t pipe, uint32_t group_idx);
void     bd_dawn_cmp_pipeline_release(uint64_t pipe);
void     bd_dawn_cmp_bgl_release(uint64_t bgl);

// Creates a bind group with binding 0 = uniform buffer slice (ubo_off, ubo_size)
// and bindings 1..storage_count = full storage buffers b1..b7 (max 7).
uint64_t bd_dawn_cmp_bg_create(uint64_t dev, uint64_t bgl,
                               uint64_t ubo_buf, uint64_t ubo_off, uint64_t ubo_size,
                               uint32_t storage_count,
                               uint64_t b1, uint64_t b2, uint64_t b3, uint64_t b4,
                               uint64_t b5, uint64_t b6, uint64_t b7);
void     bd_dawn_cmp_bg_release(uint64_t bg);

// Command encoding and compute pass dispatch.
uint64_t bd_dawn_cmp_enc_create(uint64_t dev);
void     bd_dawn_cmp_enc_copy_buf(uint64_t enc,
                                  uint64_t src, uint64_t src_off,
                                  uint64_t dst, uint64_t dst_off,
                                  uint64_t size);
void     bd_dawn_cmp_enc_submit(uint64_t queue, uint64_t enc);
void     bd_dawn_cmp_enc_discard(uint64_t enc);

uint64_t bd_dawn_cmp_pass_begin(uint64_t enc);
void     bd_dawn_cmp_pass_set_pipeline(uint64_t pass, uint64_t pipe);
void     bd_dawn_cmp_pass_set_bg(uint64_t pass, uint32_t group_idx, uint64_t bg);
void     bd_dawn_cmp_pass_dispatch(uint64_t pass, uint32_t gx, uint32_t gy, uint32_t gz);
void     bd_dawn_cmp_pass_end(uint64_t pass);

// ---- BDGP v2 explicit-layout compute extensions -----------------------------

#define BD_DAWN_CMP_MAX_BINDINGS      16u

#define BD_DAWN_CMP_KIND_UBO_RING     0u
#define BD_DAWN_CMP_KIND_BUF          1u
#define BD_DAWN_CMP_KIND_TEX_VIEW     2u
#define BD_DAWN_CMP_KIND_STORAGE_TEX  3u
#define BD_DAWN_CMP_KIND_SAMPLER      4u

// Layout entry flags (bit 0 is shared: HAS_DYNAMIC_OFFSET for UBO_RING/BUF,
// MULTISAMPLED for TEX_VIEW).
#define BD_DAWN_CMP_FLAG_DYN_OFFSET   0x01u
#define BD_DAWN_CMP_FLAG_MULTISAMPLED 0x01u
#define BD_DAWN_CMP_FLAG_READ_ONLY    0x02u
#define BD_DAWN_CMP_FLAG_READ_WRITE   0x04u
#define BD_DAWN_CMP_FLAG_UNIFORM      0x08u

typedef struct BdDawnBindEntry {
    uint32_t binding;
    uint32_t kind;   // BD_DAWN_CMP_KIND_*
    uint64_t handle; // WGPUBuffer, WGPUTextureView, or WGPUSampler
    uint64_t offset; // buffer offset (bytes)
    uint64_t size;   // buffer size (bytes)
} BdDawnBindEntry;

// Creates a validated explicit compute WGPUBindGroupLayout from BDGP op 38
// 5-byte entries: [binding:u8, kind:u8, dim:u8, sample_or_fmt:u8, flags:u8]*.
// Rejects count > 16, duplicate bindings, unknown flags/sample types,
// READ_ONLY|READ_WRITE together, and unsupported/DEPTH24PLUS storage formats.
uint64_t bd_dawn_cmp_bgl_create(uint64_t inst, uint64_t dev,
                                const uint8_t *entries, size_t entries_len,
                                uint8_t *err_out, size_t err_cap,
                                uint32_t *err_len_out);

// Creates a validated compute pipeline with an explicit WGPUPipelineLayout
// (never auto layout; rejects pl == 0).
uint64_t bd_dawn_cmp_pipeline_create_ex(uint64_t inst, uint64_t dev,
                                        uint64_t pl, uint64_t mod,
                                        const uint8_t *entry, size_t entry_len,
                                        uint8_t *err_out, size_t err_cap,
                                        uint32_t *err_len_out);

// Creates a compute bind group with up to 16 mixed buffer, texture view,
// storage texture view, and sampler entries.
uint64_t bd_dawn_cmp_bg_create_ex(uint64_t dev, uint64_t bgl,
                                  const BdDawnBindEntry *entries, uint32_t count);

// Flat LE byte-packed wrapper over bd_dawn_cmp_bg_create_ex (32 B per entry:
// [binding:u32, kind:u32, handle:u64, offset:u64, size:u64]).
uint64_t bd_dawn_cmp_bg_create_packed(uint64_t dev, uint64_t bgl,
                                      const uint8_t *packed, size_t packed_len);

void     bd_dawn_cmp_pass_set_bg_dyn(uint64_t pass, uint32_t group_idx, uint64_t bg,
                                     const uint32_t *dyn_offs, size_t dyn_count);
void     bd_dawn_cmp_pass_dispatch_indirect(uint64_t pass, uint64_t buf, uint64_t offset);

// Waits for all submitted queue work to finish. Returns 1 on success, 0 on error.
uint32_t bd_dawn_cmp_wait_idle(uint64_t inst, uint64_t dev, uint64_t queue);

#ifdef __cplusplus
}
#endif

#endif /* BLEED_DAWN_COMPUTE_H */
