// Flat C ABI bridge between Bleed's pure-Blood BDGP executor (bdgp.blood) and
// Dawn (webgpu.h), including zero-copy shared present textures for pkg/ui.
// All BDGP decoding, resource tables, bind-group caching, and state tracking
// live in Blood; this header only exposes opaque u64 handles and flat scalars.
#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Texture format codes shared with bdgp.blood.
#define BD_DAWN_FMT_RGBA8 0u
#define BD_DAWN_FMT_R8    1u
#define BD_DAWN_FMT_BGRA8 2u

// Buffer usage bitmask (matches WGPUBufferUsage).
#define BD_DAWN_BUF_MAP_READ 0x0001u
#define BD_DAWN_BUF_COPY_SRC 0x0004u
#define BD_DAWN_BUF_COPY_DST 0x0008u
#define BD_DAWN_BUF_INDEX    0x0010u
#define BD_DAWN_BUF_VERTEX   0x0020u
#define BD_DAWN_BUF_UNIFORM  0x0040u
#define BD_DAWN_BUF_STORAGE  0x0080u

// Texture usage bitmask (matches WGPUTextureUsage).
#define BD_DAWN_TEX_COPY_SRC   0x0001u
#define BD_DAWN_TEX_COPY_DST   0x0002u
#define BD_DAWN_TEX_BINDING    0x0004u
#define BD_DAWN_TEX_RENDER_ATT 0x0010u

// Present sharing modes returned by bd_dawn_present_mode.
#define BD_DAWN_PRESENT_READBACK  0u
#define BD_DAWN_PRESENT_IOSURFACE 1u
#define BD_DAWN_PRESENT_DXGI      2u
#define BD_DAWN_PRESENT_WGPU_VIEW 3u

// Return codes from bd_dawn_present_end_and_bind.
#define BD_DAWN_BIND_ERR      0u
#define BD_DAWN_BIND_ZEROCOPY 1u
#define BD_DAWN_BIND_READBACK 2u

// Starts Dawn adapter/device creation on a background thread when beneficial
// (Windows D3D12) so it overlaps native window and font initialization.
void     bd_dawn_prewarm(void);
uint64_t bd_dawn_create(uint64_t ui_host);
void     bd_dawn_destroy(uint64_t ctx);
uint32_t bd_dawn_max_tex_dim(uint64_t ctx);
uint64_t bd_dawn_max_buf_size(uint64_t ctx);
uint64_t bd_dawn_max_storage_size(uint64_t ctx);
uint32_t bd_dawn_is_lost(uint64_t ctx);
uint32_t bd_dawn_error_count(uint64_t ctx);
uint32_t bd_dawn_present_mode(uint64_t ctx);
uint32_t bd_dawn_swap_format(uint64_t ctx);
uint64_t bd_dawn_instance(uint64_t ctx);
uint64_t bd_dawn_device(uint64_t ctx);
uint64_t bd_dawn_queue(uint64_t ctx);
uint32_t bd_dawn_adapter_name(uint64_t ctx, uint8_t *out, size_t out_len);
uint32_t bd_dawn_wait_idle(uint64_t ctx);
void     bd_dawn_tick(uint64_t ctx);

uint64_t bd_dawn_buf_create(uint64_t ctx, uint64_t size, uint32_t usage);
void     bd_dawn_buf_write(uint64_t ctx, uint64_t buf, uint64_t offset, const uint8_t *data, size_t len);
void     bd_dawn_buf_release(uint64_t buf);
uint32_t bd_dawn_buf_read_sync(uint64_t ctx, uint64_t buf, uint8_t *out, size_t out_len);

uint64_t bd_dawn_sampler_create(uint64_t ctx, uint32_t linear, uint32_t repeat);
void     bd_dawn_sampler_release(uint64_t samp);

uint64_t bd_dawn_tex_create(uint64_t ctx, uint32_t w, uint32_t h, uint32_t fmt, uint32_t usage);
uint64_t bd_dawn_tex_view_create(uint64_t tex);
void     bd_dawn_tex_view_release(uint64_t view);
void     bd_dawn_tex_release(uint64_t tex);
void     bd_dawn_tex_write(uint64_t ctx, uint64_t tex, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                           uint32_t bytes_per_row, const uint8_t *data, size_t len);
void     bd_dawn_tex_write_ptr(uint64_t ctx, uint64_t tex, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                               uint32_t bytes_per_row, uint64_t data_ptr, uint64_t len);

uint64_t bd_dawn_scene_bgl_create(uint64_t ctx, uint32_t frame_ubo_size);
uint64_t bd_dawn_draw_bgl_create(uint64_t ctx, uint32_t ubo_size, uint32_t vert_vis,
                                 uint32_t tex_count, uint32_t tb0, uint32_t tb1, uint32_t tb2,
                                 int32_t samp_bind);
void     bd_dawn_bgl_release(uint64_t bgl);
uint64_t bd_dawn_pl_create(uint64_t ctx, uint64_t bgl0, uint64_t bgl1);
void     bd_dawn_pl_release(uint64_t pl);

uint64_t bd_dawn_scene_bg_create(uint64_t ctx, uint64_t bgl, uint64_t ubo_buf, uint32_t ubo_size,
                                 uint64_t b0, uint64_t b1, uint64_t b2);
uint64_t bd_dawn_draw_bg_create(uint64_t ctx, uint64_t bgl, uint64_t ubo_buf, uint32_t ubo_size,
                                uint32_t tex_count,
                                uint32_t tb0, uint64_t v0,
                                uint32_t tb1, uint64_t v1,
                                uint32_t tb2, uint64_t v2,
                                int32_t samp_bind, uint64_t samp);
void     bd_dawn_bg_release(uint64_t bg);

uint64_t bd_dawn_shader_create(uint64_t ctx, const uint8_t *wgsl, size_t len, uint32_t validate,
                               uint8_t *err_out, size_t err_cap, uint32_t *err_len_out);
void     bd_dawn_shader_release(uint64_t mod);
uint64_t bd_dawn_pipeline_create(uint64_t ctx, uint64_t pl, uint64_t mod,
                                 uint32_t has_tris_vb, uint32_t premul_blend, uint32_t fmt,
                                 uint32_t validate, uint8_t *err_out, size_t err_cap, uint32_t *err_len_out);
uint64_t bd_dawn_pipeline_create_async(uint64_t ctx, uint64_t pl, uint64_t mod,
                                       uint32_t has_tris_vb, uint32_t premul_blend, uint32_t fmt);
uint64_t bd_dawn_pipeline_wait_async(uint64_t ctx, uint64_t req,
                                     uint8_t *err_out, size_t err_cap, uint32_t *err_len_out);
void     bd_dawn_pipeline_release(uint64_t pipe);

// Populates a WGPUDawnCacheDeviceDescriptor backed by Bleed's persistent disk
// shader/pipeline cache. Returns 1 when enabled, 0 when disabled or unavailable.
int      bd_dawn_fill_cache_desc(void *out_cache_desc);

uint64_t bd_dawn_enc_create(uint64_t ctx);
void     bd_dawn_enc_submit(uint64_t ctx, uint64_t enc);
void     bd_dawn_enc_discard(uint64_t enc);
void     bd_dawn_enc_copy_tex(uint64_t enc, uint64_t src, uint32_t sx, uint32_t sy,
                              uint64_t dst, uint32_t dx, uint32_t dy, uint32_t w, uint32_t h);
void     bd_dawn_enc_copy_tex_to_buf(uint64_t enc, uint64_t src, uint32_t sx, uint32_t sy,
                                     uint64_t buf, uint32_t bpr, uint32_t rows, uint32_t w, uint32_t h);

uint64_t bd_dawn_pass_begin(uint64_t enc, uint64_t view, uint32_t do_clear,
                            float r, float g, float b, float a);
void     bd_dawn_pass_end(uint64_t pass);
void     bd_dawn_pass_viewport(uint64_t pass, uint32_t x, uint32_t y, uint32_t w, uint32_t h);
void     bd_dawn_pass_scissor(uint64_t pass, uint32_t x, uint32_t y, uint32_t w, uint32_t h);
void     bd_dawn_pass_set_pipeline(uint64_t pass, uint64_t pipe);
void     bd_dawn_pass_set_vb(uint64_t pass, uint32_t slot, uint64_t buf);
void     bd_dawn_pass_set_ib_u32(uint64_t pass, uint64_t buf);
void     bd_dawn_pass_set_bg_dyn(uint64_t pass, uint32_t group, uint64_t bg, uint32_t dyn_off);
void     bd_dawn_pass_set_bg(uint64_t pass, uint32_t group, uint64_t bg);
void     bd_dawn_pass_draw(uint64_t pass, uint32_t vc, uint32_t ic, uint32_t fv, uint32_t fi);
void     bd_dawn_pass_draw_indexed(uint64_t pass, uint32_t ic, uint32_t inst, uint32_t fi,
                                   int32_t bv, uint32_t f_inst);

uint32_t bd_dawn_present_configure(uint64_t ctx, uint32_t w, uint32_t h);
uint64_t bd_dawn_present_begin(uint64_t ctx);
uint32_t bd_dawn_present_end_and_bind(uint64_t ctx, uint64_t ui_host, uint32_t slot);
uint32_t bd_dawn_present_readback(uint64_t ctx, uint8_t *out_rgba, size_t out_len);

#ifdef __cplusplus
}
#endif