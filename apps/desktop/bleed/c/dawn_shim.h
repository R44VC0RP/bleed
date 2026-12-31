// Flat C ABI bridge between Bleed's pure-Blood BDGP v1/v2 executor (bdgp.blood)
// and Dawn (webgpu.h), including zero-copy shared present textures for pkg/ui.
// All BDGP decoding, resource tables, bind-group caching, and state tracking
// live in Blood; this header only exposes opaque u64 handles and flat scalars.
#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Texture format codes shared with bdgp.blood.
// Note: code 2 is BGRA8 (for native BWC2 overlay/ruler layers); BDGP's
// TEX_FMT_RGBA8_RT (2) is mapped to BD_DAWN_FMT_RGBA8 (0) by bdgp.blood.
// Codes 3..15 match BDGP v2 TEX_FMT_* directly.
#define BD_DAWN_FMT_RGBA8       0u
#define BD_DAWN_FMT_R8          1u
#define BD_DAWN_FMT_BGRA8       2u
#define BD_DAWN_FMT_RGBA16F     3u
#define BD_DAWN_FMT_RGBA32F     4u
#define BD_DAWN_FMT_R16F        5u
#define BD_DAWN_FMT_R16U        6u
#define BD_DAWN_FMT_RGBA16U     7u
#define BD_DAWN_FMT_R32F        8u
#define BD_DAWN_FMT_RG11B10F    9u
#define BD_DAWN_FMT_R32U        10u
#define BD_DAWN_FMT_RG16F       11u
#define BD_DAWN_FMT_RG16S       12u
#define BD_DAWN_FMT_RG32F       13u
#define BD_DAWN_FMT_RGBA16UNORM 14u
#define BD_DAWN_FMT_DEPTH24PLUS 15u
#define BD_DAWN_FMT_NONE        0xffffffffu

// Texture / view dimension codes (matches BDGP v2 dim).
#define BD_DAWN_DIM_2D       0u
#define BD_DAWN_DIM_3D       1u
#define BD_DAWN_DIM_2D_ARRAY 2u

// Texture sampleType codes (matches BDGP v2).
#define BD_DAWN_ST_FLOAT  0u
#define BD_DAWN_ST_UNFILT 1u
#define BD_DAWN_ST_UINT   2u
#define BD_DAWN_ST_SINT   3u
#define BD_DAWN_ST_DEPTH  4u

// Buffer usage bitmask (matches WGPUBufferUsage).
#define BD_DAWN_BUF_MAP_READ      0x0001u
#define BD_DAWN_BUF_MAP_WRITE     0x0002u
#define BD_DAWN_BUF_COPY_SRC      0x0004u
#define BD_DAWN_BUF_COPY_DST      0x0008u
#define BD_DAWN_BUF_INDEX         0x0010u
#define BD_DAWN_BUF_VERTEX        0x0020u
#define BD_DAWN_BUF_UNIFORM       0x0040u
#define BD_DAWN_BUF_STORAGE       0x0080u
#define BD_DAWN_BUF_INDIRECT      0x0100u
#define BD_DAWN_BUF_QUERY_RESOLVE 0x0200u

// Texture usage bitmask (matches WGPUTextureUsage).
#define BD_DAWN_TEX_COPY_SRC   0x0001u
#define BD_DAWN_TEX_COPY_DST   0x0002u
#define BD_DAWN_TEX_BINDING    0x0004u
#define BD_DAWN_TEX_STORAGE    0x0008u
#define BD_DAWN_TEX_RENDER_ATT 0x0010u

// GpuCaps.features bitmask (matches BDGP v2 / web/host/bd-rhi-webgpu.js GPU_CAP).
#define BD_DAWN_CAP_SHADER_F16               (1u << 0)
#define BD_DAWN_CAP_SUBGROUPS                (1u << 1)
#define BD_DAWN_CAP_FLOAT32_FILTERABLE       (1u << 2)
#define BD_DAWN_CAP_FLOAT32_BLENDABLE        (1u << 3)
#define BD_DAWN_CAP_RG11B10UFLOAT_RENDERABLE (1u << 4)
#define BD_DAWN_CAP_HAS_COMPUTE              (1u << 5)
#define BD_DAWN_CAP_HDR_SWAPCHAIN            (1u << 6)
#define BD_DAWN_CAP_IS_FALLBACK_ADAPTER      (1u << 7)
#define BD_DAWN_CAP_TEXTURE_FORMATS_TIER1    (1u << 12)
#define BD_DAWN_CAP_DESKTOP_EDR              (1u << 13)

// Async buffer map status returned by bd_dawn_buf_map_poll.
#define BD_DAWN_MAP_PENDING  0u
#define BD_DAWN_MAP_OK       1u
#define BD_DAWN_MAP_ERROR    2u
#define BD_DAWN_MAP_LOST     3u
#define BD_DAWN_MAP_CANCELED 4u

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
// Joins and frees any unconsumed background prewarm context (no-op if none).
void     bd_dawn_prewarm_cancel(void);
uint64_t bd_dawn_create(uint64_t ui_host);
void     bd_dawn_destroy(uint64_t ctx);
uint32_t bd_dawn_features(uint64_t ctx);
// Writes 9 u32 limits into `out`:
// [max_tex_dim_3d, max_array_layers, max_wg_per_dim, max_wg_storage,
//  max_wg_invoc, max_stor_bufs, max_stor_texs, min_ubo_align, min_stor_align].
// Returns 1 on success, 0 if ctx is 0 or cap < 9.
uint32_t bd_dawn_limits_ex(uint64_t ctx, uint32_t *out, size_t cap);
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
void     bd_dawn_log_error(const uint8_t *msg, size_t len);

uint64_t bd_dawn_buf_create(uint64_t ctx, uint64_t size, uint32_t usage);
void     bd_dawn_buf_write(uint64_t ctx, uint64_t buf, uint64_t offset, const uint8_t *data, size_t len);
void     bd_dawn_buf_release(uint64_t buf);
void     bd_dawn_buf_destroy(uint64_t buf);
uint32_t bd_dawn_buf_read_sync(uint64_t ctx, uint64_t buf, uint8_t *out, size_t out_len);

// Non-blocking async readback over wgpuBufferMapAsync. Retains its own ref on
// `buf`; caller must call bd_dawn_buf_map_release exactly once per non-zero req.
uint64_t bd_dawn_buf_map_read_async(uint64_t ctx, uint64_t buf, uint64_t len);
uint32_t bd_dawn_buf_map_poll(uint64_t ctx, uint64_t req);
uint32_t bd_dawn_buf_map_copy(uint64_t req, uint64_t src_off, uint8_t *out, size_t out_len);
uint32_t bd_dawn_buf_map_copy_rows(uint64_t req, uint32_t src_bpr, uint32_t row_bytes,
                                   uint32_t rows, uint8_t *out, size_t out_len);
void     bd_dawn_buf_map_release(uint64_t ctx, uint64_t req);

uint64_t bd_dawn_sampler_create(uint64_t ctx, uint32_t linear, uint32_t repeat);
uint64_t bd_dawn_sampler_create_compare(uint64_t ctx);
void     bd_dawn_sampler_release(uint64_t samp);

uint64_t bd_dawn_tex_create(uint64_t ctx, uint32_t w, uint32_t h, uint32_t fmt, uint32_t usage);
uint64_t bd_dawn_tex_create_ex(uint64_t ctx, uint32_t w, uint32_t h, uint32_t d,
                               uint32_t fmt, uint32_t dim, uint32_t mips, uint32_t usage);
uint64_t bd_dawn_tex_view_create(uint64_t tex);
uint64_t bd_dawn_tex_view_create_ex(uint64_t tex, uint32_t view_dim,
                                    uint32_t base_mip, uint32_t mip_count,
                                    uint32_t base_layer, uint32_t layer_count);
void     bd_dawn_tex_view_release(uint64_t view);
void     bd_dawn_tex_release(uint64_t tex);
void     bd_dawn_tex_write(uint64_t ctx, uint64_t tex, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                           uint32_t bytes_per_row, const uint8_t *data, size_t len);
void     bd_dawn_tex_write_3d(uint64_t ctx, uint64_t tex, uint32_t mip,
                              uint32_t x, uint32_t y, uint32_t z,
                              uint32_t w, uint32_t h, uint32_t d,
                              uint32_t bytes_per_row, uint32_t rows_per_image,
                              const uint8_t *data, size_t len);
void     bd_dawn_tex_write_ptr(uint64_t ctx, uint64_t tex, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                               uint32_t bytes_per_row, uint64_t data_ptr, uint64_t len);

uint64_t bd_dawn_scene_bgl_create(uint64_t ctx, uint32_t frame_ubo_size);
uint64_t bd_dawn_draw_bgl_create(uint64_t ctx, uint32_t ubo_size, uint32_t vert_vis,
                                 uint32_t tex_count, uint32_t tb0, uint32_t tb1, uint32_t tb2,
                                 int32_t samp_bind);
// `slots` packs 3 bytes per texture slot: [binding, view_dim, sample_type], max 6 slots.
uint64_t bd_dawn_draw_bgl_create_ex(uint64_t ctx, uint32_t ubo_size, uint32_t vert_vis,
                                    const uint8_t *slots, size_t slots_len, int32_t samp_bind);
void     bd_dawn_bgl_add_ref(uint64_t bgl);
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
uint64_t bd_dawn_draw_bg_create_ex(uint64_t ctx, uint64_t bgl, uint64_t ubo_buf, uint32_t ubo_size,
                                   const uint32_t *bindings, size_t bindings_len,
                                   const uint64_t *views, size_t views_len,
                                   int32_t samp_bind, uint64_t samp);
void     bd_dawn_bg_release(uint64_t bg);

uint64_t bd_dawn_shader_create(uint64_t ctx, const uint8_t *wgsl, size_t len, uint32_t validate,
                               uint8_t *err_out, size_t err_cap, uint32_t *err_len_out);
void     bd_dawn_shader_release(uint64_t mod);
uint64_t bd_dawn_pipeline_create(uint64_t ctx, uint64_t pl, uint64_t mod,
                                 uint32_t has_tris_vb, uint32_t premul_blend, uint32_t fmt,
                                 uint32_t validate, uint8_t *err_out, size_t err_cap, uint32_t *err_len_out);
uint64_t bd_dawn_pipeline_create_ex(uint64_t ctx, uint64_t pl, uint64_t mod,
                                    uint32_t has_tris_vb, uint32_t premul_blend,
                                    uint32_t fmt0, uint32_t fmt1, uint32_t has_depth,
                                    uint32_t validate, uint8_t *err_out, size_t err_cap, uint32_t *err_len_out);
uint64_t bd_dawn_pipeline_create_async(uint64_t ctx, uint64_t pl, uint64_t mod,
                                       uint32_t has_tris_vb, uint32_t premul_blend, uint32_t fmt);
uint64_t bd_dawn_pipeline_create_async_ex(uint64_t ctx, uint64_t pl, uint64_t mod,
                                          uint32_t has_tris_vb, uint32_t premul_blend,
                                          uint32_t fmt0, uint32_t fmt1, uint32_t has_depth);
uint64_t bd_dawn_pipeline_wait_async(uint64_t ctx, uint64_t req,
                                     uint8_t *err_out, size_t err_cap, uint32_t *err_len_out);
// Shuts down the async pipeline worker pool, canceling queued unstarted requests
// and draining active ones (also called automatically by bd_dawn_destroy).
void     bd_dawn_pipeline_cancel_queued(uint64_t ctx);
void     bd_dawn_pipeline_release(uint64_t pipe);

// Populates a WGPUDawnCacheDeviceDescriptor backed by Bleed's persistent disk
// shader/pipeline cache. Returns 1 when enabled, 0 when disabled or unavailable.
int      bd_dawn_fill_cache_desc(void *out_cache_desc);

uint64_t bd_dawn_enc_create(uint64_t ctx);
void     bd_dawn_enc_submit(uint64_t ctx, uint64_t enc);
uint32_t bd_dawn_enc_submit_checked(uint64_t ctx, uint64_t enc);
void     bd_dawn_enc_discard(uint64_t enc);
void     bd_dawn_enc_copy_buf(uint64_t enc, uint64_t src, uint64_t src_off,
                              uint64_t dst, uint64_t dst_off, uint64_t size);
void     bd_dawn_enc_copy_tex(uint64_t enc, uint64_t src, uint32_t sx, uint32_t sy,
                              uint64_t dst, uint32_t dx, uint32_t dy, uint32_t w, uint32_t h);
void     bd_dawn_enc_copy_tex_to_buf(uint64_t enc, uint64_t src, uint32_t sx, uint32_t sy,
                                     uint64_t buf, uint32_t bpr, uint32_t rows, uint32_t w, uint32_t h);
void     bd_dawn_enc_copy_tex_to_buf_ex(uint64_t enc, uint64_t src, uint32_t mip,
                                        uint32_t sx, uint32_t sy, uint32_t sz,
                                        uint64_t buf, uint64_t buf_off,
                                        uint32_t bpr, uint32_t rows, uint32_t w, uint32_t h);
void     bd_dawn_enc_copy_buf_to_tex(uint64_t enc, uint64_t buf, uint64_t buf_off,
                                     uint32_t bpr, uint32_t rows,
                                     uint64_t dst, uint32_t mip,
                                     uint32_t dx, uint32_t dy, uint32_t dz,
                                     uint32_t w, uint32_t h);

uint64_t bd_dawn_pass_begin(uint64_t enc, uint64_t view, uint32_t do_clear,
                            float r, float g, float b, float a);
// clear_mask: bit 0 = c0, bit 1 = c1, bit 2 = depth. c1_view / depth_view may be 0.
uint64_t bd_dawn_pass_begin_mrt(uint64_t enc, uint64_t c0_view, uint64_t c1_view, uint64_t depth_view,
                                uint32_t clear_mask,
                                float c0r, float c0g, float c0b, float c0a,
                                float c1r, float c1g, float c1b, float c1a,
                                float depth_clear);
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
