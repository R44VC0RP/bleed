// Uniform native 2D raster and text surface C ABI driven by Bleed's pure-Blood
// BWC2 v1 decoder (bwc2.blood).
//
// Implementations:
//   - c2d_mac.m   : CoreGraphics + CoreText
//   - c2d_win.c   : Direct2D + DirectWrite (or GDI+ fallback)
//   - c2d_linux.c : Cairo + Pango/HarfBuzz/FreeType/Fontconfig
//
// Coordinate space is top-left origin, +X right, +Y down (matching Canvas 2D).
// Output pixels are top-down, sRGB-encoded, premultiplied RGBA8 (R, G, B, A).
// All BWC2 decoding, CSS color parsing, and CSS font shorthand parsing live in
// Blood (bwc2.blood); this ABI receives parsed floats, RGBA channels, and
// normalized font parameters.
#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Composite operations (matches Canvas 2D globalCompositeOperation).
#define BD_C2D_COMP_SOURCE_OVER      0u
#define BD_C2D_COMP_SOURCE_IN        1u
#define BD_C2D_COMP_SOURCE_OUT       2u
#define BD_C2D_COMP_SOURCE_ATOP      3u
#define BD_C2D_COMP_DEST_OVER        4u
#define BD_C2D_COMP_DEST_IN          5u
#define BD_C2D_COMP_DEST_OUT         6u
#define BD_C2D_COMP_DEST_ATOP        7u
#define BD_C2D_COMP_LIGHTER          8u
#define BD_C2D_COMP_COPY             9u
#define BD_C2D_COMP_XOR              10u
#define BD_C2D_COMP_MULTIPLY         11u
#define BD_C2D_COMP_SCREEN           12u
#define BD_C2D_COMP_OVERLAY          13u
#define BD_C2D_COMP_DARKEN           14u
#define BD_C2D_COMP_LIGHTEN          15u
#define BD_C2D_COMP_DIFFERENCE       16u

// Line caps / joins / text align / text baseline.
#define BD_C2D_CAP_BUTT    0u
#define BD_C2D_CAP_ROUND   1u
#define BD_C2D_CAP_SQUARE  2u

#define BD_C2D_JOIN_MITER  0u
#define BD_C2D_JOIN_ROUND  1u
#define BD_C2D_JOIN_BEVEL  2u

#define BD_C2D_ALIGN_LEFT   0u
#define BD_C2D_ALIGN_CENTER 1u
#define BD_C2D_ALIGN_RIGHT  2u

#define BD_C2D_BASE_ALPHABETIC 0u
#define BD_C2D_BASE_TOP        1u
#define BD_C2D_BASE_MIDDLE     2u
#define BD_C2D_BASE_BOTTOM     3u

// Font flags passed to bd_c2d_set_font / bd_c2d_measure_run.
#define BD_C2D_FONT_ITALIC     1u
#define BD_C2D_FONT_SMALL_CAPS 2u

// Surface lifecycle and pixel access.
uint64_t bd_c2d_create(uint32_t w, uint32_t h);
void     bd_c2d_destroy(uint64_t s);
// Resizes the surface. When grow_only != 0, keeps a larger backing buffer and
// only clears/resets state when reset_state != 0. Returns 1 on success.
uint32_t bd_c2d_resize(uint64_t s, uint32_t w, uint32_t h, uint32_t grow_only);
// Resets state stack, clip, path, and transform to defaults without reallocating.
void     bd_c2d_reset_state(uint64_t s);
uint32_t bd_c2d_width(uint64_t s);
uint32_t bd_c2d_height(uint64_t s);
uint32_t bd_c2d_stride(uint64_t s);
// Flushes pending drawing and returns pointer to premultiplied RGBA8 pixels.
uint64_t bd_c2d_pixels_ptr(uint64_t s);
// Zero-swizzle access to the backend's native premultiplied 8-bit pixels
// (BGRA8 when bd_c2d_native_is_bgra() != 0, else RGBA8). Call
// bd_c2d_pixels_unlock() once the upload finishes.
uint32_t bd_c2d_native_is_bgra(void);
uint64_t bd_c2d_pixels_ptr_native(uint64_t s);
uint32_t bd_c2d_native_stride(uint64_t s);
void     bd_c2d_pixels_unlock(uint64_t s);

// State stack and transforms.
void bd_c2d_save(uint64_t s);
void bd_c2d_restore(uint64_t s);
void bd_c2d_translate(uint64_t s, float tx, float ty);
void bd_c2d_rotate(uint64_t s, float rad);
void bd_c2d_scale(uint64_t s, float sx, float sy);
void bd_c2d_transform(uint64_t s, float a, float b, float c, float d, float e, float f);
void bd_c2d_set_transform(uint64_t s, float a, float b, float c, float d, float e, float f);

// Direct rectangle ops.
void bd_c2d_clear_rect(uint64_t s, float x, float y, float w, float h);
void bd_c2d_fill_rect(uint64_t s, float x, float y, float w, float h);
void bd_c2d_stroke_rect(uint64_t s, float x, float y, float w, float h);

// Path building (fill/stroke/clip preserve the current path until begin_path).
void bd_c2d_begin_path(uint64_t s);
void bd_c2d_close_path(uint64_t s);
void bd_c2d_move_to(uint64_t s, float x, float y);
void bd_c2d_line_to(uint64_t s, float x, float y);
void bd_c2d_quad_to(uint64_t s, float cx, float cy, float x, float y);
void bd_c2d_bezier_to(uint64_t s, float c1x, float c1y, float c2x, float c2y, float x, float y);
void bd_c2d_arc(uint64_t s, float x, float y, float r, float start, float end, uint32_t ccw);
void bd_c2d_ellipse(uint64_t s, float x, float y, float rx, float ry, float rot, float start, float end, uint32_t ccw);
void bd_c2d_rect(uint64_t s, float x, float y, float w, float h);
void bd_c2d_round_rect(uint64_t s, float x, float y, float w, float h, float tl, float tr, float br, float bl);
void bd_c2d_fill(uint64_t s, uint32_t evenodd);
void bd_c2d_stroke(uint64_t s);
void bd_c2d_clip(uint64_t s, uint32_t evenodd);

// Paint & stroke style (colors are straight sRGB in 0..1).
void bd_c2d_set_fill_rgba(uint64_t s, float r, float g, float b, float a);
void bd_c2d_set_stroke_rgba(uint64_t s, float r, float g, float b, float a);
// `stops` is `count * 5` floats: (t, r, g, b, a) each in 0..1.
void bd_c2d_set_fill_linear_grad(uint64_t s, float x0, float y0, float x1, float y1,
                                 const float *stops, size_t stops_len, uint32_t count);
void bd_c2d_set_fill_radial_grad(uint64_t s, float x0, float y0, float r0, float x1, float y1, float r1,
                                 const float *stops, size_t stops_len, uint32_t count);
void bd_c2d_set_line_width(uint64_t s, float w);
void bd_c2d_set_line_cap(uint64_t s, uint32_t cap);
void bd_c2d_set_line_join(uint64_t s, uint32_t join);
void bd_c2d_set_line_dash(uint64_t s, float a, float b);
void bd_c2d_set_line_dash_offset(uint64_t s, float off);
void bd_c2d_set_global_alpha(uint64_t s, float a);
void bd_c2d_set_composite(uint64_t s, uint32_t op);
void bd_c2d_set_shadow(uint64_t s, float blur, float ox, float oy, float r, float g, float b, float a);

// Images & offscreen surface blits.
// `rgba` is straight-alpha RGBA8, placed directly in device pixels (ignoring CTM).
void bd_c2d_put_rgba(uint64_t s, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                     const uint8_t *rgba, size_t len);
void bd_c2d_draw_surface(uint64_t dst, uint64_t src, float dx, float dy, float dw, float dh);

// Text & fonts.
// `families` is a NUL-free, newline-separated list of candidate family names in
// priority order (e.g. "Inter Variable\nInter\nsans-serif").
// `features` is a comma-separated list of "tag=val" pairs (e.g. "tnum=1,liga=0").
// `axes` is a comma-separated list of variable-font "tag=val" pairs with
// case-sensitive tags (e.g. "wdth=75,slnt=-7.5"). They win over `weight` and the
// automatic optical size, and axes the font lacks are ignored. `axes` belongs to
// the font: bd_c2d_set_font replaces it and bd_c2d_set_font_features keeps it.
#define BD_C2D_MAX_AXES 32
// Room for BD_C2D_MAX_AXES pairs of at most 16 bytes each, plus a NUL.
#define BD_C2D_AXES_CAP 528

// Reads the next "tag=val" pair of `axes` from `*pos`. The tag is packed with
// its first byte highest. Returns 0 at the end.
static inline int bd_c2d_next_axis(const uint8_t *axes, size_t len, size_t *pos, uint32_t *tag, double *val) {
    while (axes && *pos < len) {
        size_t i = *pos, end = i;
        while (end < len && axes[end] != ',') end++;
        *pos = end < len ? end + 1 : end;
        if (end - i < 6 || axes[i + 4] != '=') continue;
        uint32_t t = 0;
        for (size_t k = 0; k < 4; k++) t = (t << 8) | axes[i + k];
        i += 5;
        int neg = axes[i] == '-';
        if (neg) i++;
        double v = 0.0, scale = 1.0;
        int digits = 0, dot = 0, ok = 1;
        for (; i < end; i++) {
            uint8_t c = axes[i];
            if (c >= '0' && c <= '9') {
                digits++;
                if (dot) { scale *= 0.1; v += (c - '0') * scale; }
                else v = v * 10.0 + (c - '0');
            } else if (c == '.' && !dot) {
                dot = 1;
            } else {
                ok = 0;
                break;
            }
        }
        if (!ok || !digits) continue;
        *tag = t;
        *val = neg ? -v : v;
        return 1;
    }
    return 0;
}

void bd_c2d_set_font(uint64_t s, const uint8_t *families, size_t fam_len,
                     float size_px, uint32_t weight, uint32_t flags,
                     const uint8_t *features, size_t feat_len,
                     const uint8_t *axes, size_t axes_len);
void bd_c2d_set_font_features(uint64_t s, const uint8_t *features, size_t feat_len);
void bd_c2d_set_text_align(uint64_t s, uint32_t align);
void bd_c2d_set_text_baseline(uint64_t s, uint32_t baseline);
void bd_c2d_set_letter_spacing(uint64_t s, float px);
void bd_c2d_draw_text(uint64_t s, const uint8_t *text, size_t len, float x, float y, uint32_t is_stroke);

// Writes 3 little-endian f32s (width, ascent, descent) into `out` (12 bytes).
// Returns 12 on success, 0 on failure.
uint32_t bd_c2d_measure_run(const uint8_t *families, size_t fam_len,
                            float size_px, uint32_t weight, uint32_t flags,
                            const uint8_t *features, size_t feat_len,
                            const uint8_t *axes, size_t axes_len,
                            const uint8_t *text, size_t text_len,
                            float letter_spacing, uint8_t *out, size_t out_len);

// Registers in-memory TTF/OTF font bytes for the current process, optionally
// associating an explicit alias family name (e.g. "Inter Variable"). Returns 1 on success.
uint32_t bd_c2d_register_font_bytes(const uint8_t *alias, size_t alias_len,
                                    const uint8_t *data, size_t data_len);

// Registers a TTF/OTF font file on disk for the current process (making all
// named variable-font instances visible to both c2d and pkg/ui family lookup).
uint32_t bd_c2d_register_font_file(const uint8_t *alias, size_t alias_len,
                                   const uint8_t *path, size_t path_len);

// Writes newline-separated installed system font family names into `out`.
// Returns total byte count needed (if > out_len, output is truncated cleanly).
uint32_t bd_c2d_list_system_fonts(uint8_t *out, size_t out_len);

#ifdef __cplusplus
}
#endif