// Linux Cairo + Pango/HarfBuzz/FreeType/Fontconfig implementation of c2d_abi.h.
// Cairo CAIRO_FORMAT_ARGB32 stores native-endian premultiplied 0xAARRGGBB
// (BGRA8 on little-endian x86_64); bd_c2d_pixels_ptr swizzles into a tightly
// packed premultiplied RGBA8 mirror buffer when dirty.
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "c2d_abi.h"

#include <cairo/cairo.h>
#include <fontconfig/fontconfig.h>
#include <pango/pangocairo.h>
#include <pango/pangofc-fontmap.h>
#include <errno.h>
#include <sys/mman.h>
#include <math.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define H(p) ((uint64_t)(uintptr_t)(p))
#define P(T, h) ((T)(uintptr_t)(h))
#define BD_C2D_MAX_STACK 64
#define BD_C2D_TWO_PI 6.28318530717958647692

typedef struct C2dState {
    double           fill[4];
    double           stroke[4];
    cairo_pattern_t *grad;
    double           line_width;
    cairo_line_cap_t line_cap;
    cairo_line_join_t line_join;
    double           dash[2];
    int              has_dash;
    double           dash_offset;
    double           alpha;
    cairo_operator_t op;
    uint32_t         text_align;
    uint32_t         text_baseline;
    double           letter_spacing;
    char             families[256];
    char             features[128];
    char             axes[BD_C2D_AXES_CAP];
    float            font_size;
    uint32_t         font_weight;
    uint32_t         font_flags;
} C2dState;

typedef struct BdC2d {
    uint32_t         w, h, stride;
    uint32_t         active_w, active_h;
    cairo_surface_t *surf;
    cairo_t         *cr;
    PangoLayout     *lay;
    uint32_t         lay_gen;
    uint8_t         *rgba;
    size_t           rgba_cap;
    int              dirty;
    C2dState         stack[BD_C2D_MAX_STACK];
    int              top;
    int              cr_depth;
} BdC2d;

static pthread_mutex_t g_fc_mu = PTHREAD_MUTEX_INITIALIZER;
static atomic_uint g_fc_gen = 1u;
static _Thread_local uint32_t tl_fm_gen = 1u;

// pango_cairo_font_map_get_default() is per thread, and pango_font_map_changed()
// does not clear PangoFc's cached fontsets; refresh each thread's own font map
// when g_fc_gen advances so newly registered fonts replace cached fallbacks.
static void sync_font_map(uint32_t gen) {
    if (tl_fm_gen == gen) return;
    PangoFontMap *fm = pango_cairo_font_map_get_default();
    if (!fm) return;
    if (PANGO_IS_FC_FONT_MAP(fm)) {
        pango_fc_font_map_config_changed(PANGO_FC_FONT_MAP(fm));
    } else {
        pango_font_map_changed(fm);
    }
    tl_fm_gen = gen;
}

static void state_default(C2dState *st) {
    memset(st, 0, sizeof(*st));
    st->fill[3] = 1.0;
    st->stroke[3] = 1.0;
    st->line_width = 1.0;
    st->line_cap = CAIRO_LINE_CAP_BUTT;
    st->line_join = CAIRO_LINE_JOIN_MITER;
    st->alpha = 1.0;
    st->op = CAIRO_OPERATOR_OVER;
    strcpy(st->families, "sans-serif");
    st->font_size = 10.0f;
    st->font_weight = 400u;
}

static void state_release(C2dState *st) {
    if (st->grad) { cairo_pattern_destroy(st->grad); st->grad = NULL; }
}

static int rebuild(BdC2d *s, uint32_t w, uint32_t h) {
    if (w == 0) w = 1;
    if (h == 0) h = 1;
    if (w > 16384 || h > 16384) return 0;
    if (s->lay) { g_object_unref(s->lay); s->lay = NULL; }
    if (s->cr) { cairo_destroy(s->cr); s->cr = NULL; }
    if (s->surf) { cairo_surface_destroy(s->surf); s->surf = NULL; }
    s->surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, (int)w, (int)h);
    if (!s->surf || cairo_surface_status(s->surf) != CAIRO_STATUS_SUCCESS) return 0;
    s->cr = cairo_create(s->surf);
    if (!s->cr || cairo_status(s->cr) != CAIRO_STATUS_SUCCESS) return 0;
    s->w = w; s->h = h; s->stride = w * 4u;
    s->active_w = w; s->active_h = h;
    for (int i = 0; i <= s->top; i++) state_release(&s->stack[i]);
    s->top = 0;
    state_default(&s->stack[0]);
    cairo_save(s->cr);
    s->cr_depth = 1;
    s->dirty = 1;
    return 1;
}

uint64_t bd_c2d_create(uint32_t w, uint32_t h) {
    BdC2d *s = (BdC2d *)calloc(1, sizeof(BdC2d));
    if (!s) return 0;
    s->top = -1;
    if (!rebuild(s, w, h)) { bd_c2d_destroy(H(s)); return 0; }
    return H(s);
}

void bd_c2d_destroy(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    for (int i = 0; i <= s->top; i++) state_release(&s->stack[i]);
    if (s->lay) g_object_unref(s->lay);
    if (s->cr) cairo_destroy(s->cr);
    if (s->surf) cairo_surface_destroy(s->surf);
    free(s->rgba);
    free(s);
}

uint32_t bd_c2d_resize(uint64_t hs, uint32_t w, uint32_t h, uint32_t grow_only) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return 0u;
    if (w == 0) w = 1;
    if (h == 0) h = 1;
    if (grow_only) {
        if (s->w >= w && s->h >= h && s->cr) {
            if (w > s->active_w || h > s->active_h) s->dirty = 1;
            s->active_w = w; s->active_h = h;
            return 1u;
        }
        if (!rebuild(s, s->w > w ? s->w : w, s->h > h ? s->h : h)) return 0u;
        s->active_w = w; s->active_h = h;
        return 1u;
    }
    if (s->w == w && s->h == h && s->cr) {
        if (w > s->active_w || h > s->active_h) s->dirty = 1;
        s->active_w = w; s->active_h = h;
        return 1u;
    }
    return rebuild(s, w, h) ? 1u : 0u;
}

void bd_c2d_reset_state(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr) return;
    while (s->cr_depth > 0) { cairo_restore(s->cr); s->cr_depth--; }
    cairo_save(s->cr);
    s->cr_depth = 1;
    cairo_new_path(s->cr);
    for (int i = 0; i <= s->top; i++) state_release(&s->stack[i]);
    s->top = 0;
    state_default(&s->stack[0]);
}

uint32_t bd_c2d_width(uint64_t hs) { return hs ? P(BdC2d *, hs)->w : 0u; }
uint32_t bd_c2d_height(uint64_t hs) { return hs ? P(BdC2d *, hs)->h : 0u; }
uint32_t bd_c2d_stride(uint64_t hs) { return hs ? P(BdC2d *, hs)->stride : 0u; }

uint64_t bd_c2d_pixels_ptr(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->surf) return 0;
    size_t need = (size_t)s->stride * s->h;
    if (need > s->rgba_cap) {
        uint8_t *np = (uint8_t *)malloc(need);
        if (!np) return 0;
        free(s->rgba);
        s->rgba = np;
        s->rgba_cap = need;
        s->dirty = 1;
    }
    cairo_surface_flush(s->surf);
    if (s->dirty) {
        const uint8_t *src = cairo_image_surface_get_data(s->surf);
        int cs = cairo_image_surface_get_stride(s->surf);
        uint32_t sw = (s->active_w > 0 && s->active_w <= s->w) ? s->active_w : s->w;
        uint32_t sh = (s->active_h > 0 && s->active_h <= s->h) ? s->active_h : s->h;
        for (uint32_t y = 0; y < sh; y++) {
            const uint32_t *sr = (const uint32_t *)(const void *)(src + (size_t)y * (size_t)cs);
            uint32_t *dr = (uint32_t *)(void *)(s->rgba + (size_t)y * s->stride);
            for (uint32_t x = 0; x < sw; x++) {
                uint32_t px = sr[x];
                dr[x] = (px & 0xFF00FF00u) | ((px & 0x00FF0000u) >> 16) | ((px & 0x000000FFu) << 16);
            }
        }
        s->dirty = 0;
    }
    return H(s->rgba);
}
uint32_t bd_c2d_native_is_bgra(void) {
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    return 1u;
#else
    return 0u;
#endif
}
uint64_t bd_c2d_pixels_ptr_native(uint64_t hs) {
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->surf) return 0;
    cairo_surface_flush(s->surf);
    return H(cairo_image_surface_get_data(s->surf));
#else
    return bd_c2d_pixels_ptr(hs);
#endif
}
uint32_t bd_c2d_native_stride(uint64_t hs) {
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->surf) return 0u;
    int cs = cairo_image_surface_get_stride(s->surf);
    return cs > 0 ? (uint32_t)cs : 0u;
#else
    return bd_c2d_stride(hs);
#endif
}
void bd_c2d_pixels_unlock(uint64_t hs) { (void)hs; }

void bd_c2d_save(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr || s->top + 1 >= BD_C2D_MAX_STACK) return;
    cairo_save(s->cr);
    s->cr_depth++;
    s->stack[s->top + 1] = s->stack[s->top];
    if (s->stack[s->top + 1].grad) cairo_pattern_reference(s->stack[s->top + 1].grad);
    s->top++;
}

void bd_c2d_restore(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr || s->top <= 0) return;
    state_release(&s->stack[s->top]);
    s->top--;
    if (s->cr_depth > 1) { cairo_restore(s->cr); s->cr_depth--; }
}

void bd_c2d_translate(uint64_t hs, float tx, float ty) { if (hs) cairo_translate(P(BdC2d *, hs)->cr, tx, ty); }
void bd_c2d_rotate(uint64_t hs, float rad) { if (hs) cairo_rotate(P(BdC2d *, hs)->cr, rad); }
void bd_c2d_scale(uint64_t hs, float sx, float sy) { if (hs) cairo_scale(P(BdC2d *, hs)->cr, sx, sy); }
void bd_c2d_transform(uint64_t hs, float a, float b, float c, float d, float e, float f) {
    if (!hs) return;
    cairo_matrix_t m = { a, b, c, d, e, f };
    cairo_transform(P(BdC2d *, hs)->cr, &m);
}
void bd_c2d_set_transform(uint64_t hs, float a, float b, float c, float d, float e, float f) {
    if (!hs) return;
    cairo_matrix_t m = { a, b, c, d, e, f };
    cairo_set_matrix(P(BdC2d *, hs)->cr, &m);
}

static void apply_fill(BdC2d *s) {
    C2dState *st = &s->stack[s->top];
    cairo_set_operator(s->cr, st->op);
    if (st->grad) cairo_set_source(s->cr, st->grad);
    else cairo_set_source_rgba(s->cr, st->fill[0], st->fill[1], st->fill[2], st->fill[3] * st->alpha);
}

static void apply_stroke(BdC2d *s) {
    C2dState *st = &s->stack[s->top];
    cairo_set_operator(s->cr, st->op);
    cairo_set_source_rgba(s->cr, st->stroke[0], st->stroke[1], st->stroke[2], st->stroke[3] * st->alpha);
    cairo_set_line_width(s->cr, st->line_width);
    cairo_set_line_cap(s->cr, st->line_cap);
    cairo_set_line_join(s->cr, st->line_join);
    cairo_set_dash(s->cr, st->has_dash ? st->dash : NULL, st->has_dash ? 2 : 0, st->dash_offset);
}

void bd_c2d_clear_rect(uint64_t hs, float x, float y, float w, float h) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr) return;
    cairo_path_t *saved = cairo_copy_path(s->cr);
    cairo_save(s->cr);
    cairo_new_path(s->cr);
    cairo_rectangle(s->cr, x, y, w, h);
    cairo_set_operator(s->cr, CAIRO_OPERATOR_CLEAR);
    cairo_fill(s->cr);
    cairo_restore(s->cr);
    cairo_new_path(s->cr);
    if (saved) { cairo_append_path(s->cr, saved); cairo_path_destroy(saved); }
    s->dirty = 1;
}

void bd_c2d_fill_rect(uint64_t hs, float x, float y, float w, float h) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr) return;
    cairo_path_t *saved = cairo_copy_path(s->cr);
    cairo_new_path(s->cr);
    cairo_rectangle(s->cr, x, y, w, h);
    apply_fill(s);
    if (s->stack[s->top].grad && s->stack[s->top].alpha < 0.9999) {
        cairo_save(s->cr);
        cairo_clip(s->cr);
        cairo_paint_with_alpha(s->cr, s->stack[s->top].alpha);
        cairo_restore(s->cr);
    } else {
        cairo_fill(s->cr);
    }
    cairo_new_path(s->cr);
    if (saved) { cairo_append_path(s->cr, saved); cairo_path_destroy(saved); }
    s->dirty = 1;
}

void bd_c2d_stroke_rect(uint64_t hs, float x, float y, float w, float h) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr) return;
    cairo_path_t *saved = cairo_copy_path(s->cr);
    cairo_new_path(s->cr);
    cairo_rectangle(s->cr, x, y, w, h);
    apply_stroke(s);
    cairo_stroke(s->cr);
    cairo_new_path(s->cr);
    if (saved) { cairo_append_path(s->cr, saved); cairo_path_destroy(saved); }
    s->dirty = 1;
}

void bd_c2d_begin_path(uint64_t hs) { if (hs) cairo_new_path(P(BdC2d *, hs)->cr); }
void bd_c2d_close_path(uint64_t hs) { if (hs) cairo_close_path(P(BdC2d *, hs)->cr); }
void bd_c2d_move_to(uint64_t hs, float x, float y) { if (hs) cairo_move_to(P(BdC2d *, hs)->cr, x, y); }
void bd_c2d_line_to(uint64_t hs, float x, float y) { if (hs) cairo_line_to(P(BdC2d *, hs)->cr, x, y); }
void bd_c2d_quad_to(uint64_t hs, float cx, float cy, float x, float y) {
    if (!hs) return;
    cairo_t *cr = P(BdC2d *, hs)->cr;
    double x0 = cx, y0 = cy;
    if (cairo_has_current_point(cr)) cairo_get_current_point(cr, &x0, &y0);
    else cairo_move_to(cr, cx, cy);
    cairo_curve_to(cr, x0 + (2.0 / 3.0) * (cx - x0), y0 + (2.0 / 3.0) * (cy - y0),
                   x + (2.0 / 3.0) * (cx - x), y + (2.0 / 3.0) * (cy - y), x, y);
}
void bd_c2d_bezier_to(uint64_t hs, float c1x, float c1y, float c2x, float c2y, float x, float y) {
    if (hs) cairo_curve_to(P(BdC2d *, hs)->cr, c1x, c1y, c2x, c2y, x, y);
}
void bd_c2d_arc(uint64_t hs, float x, float y, float r, float start, float end, uint32_t ccw) {
    if (!hs || r < 0.0f) return;
    cairo_t *cr = P(BdC2d *, hs)->cr;
    if (ccw) cairo_arc_negative(cr, x, y, r, start, end);
    else cairo_arc(cr, x, y, r, start, end);
}
void bd_c2d_ellipse(uint64_t hs, float x, float y, float rx, float ry, float rot, float start, float end, uint32_t ccw) {
    if (!hs || rx <= 0.0f || ry <= 0.0f) return;
    cairo_t *cr = P(BdC2d *, hs)->cr;
    cairo_save(cr);
    cairo_translate(cr, x, y);
    cairo_rotate(cr, rot);
    cairo_scale(cr, rx, ry);
    if (ccw) cairo_arc_negative(cr, 0.0, 0.0, 1.0, start, end);
    else cairo_arc(cr, 0.0, 0.0, 1.0, start, end);
    cairo_restore(cr);
}
void bd_c2d_rect(uint64_t hs, float x, float y, float w, float h) {
    if (hs) cairo_rectangle(P(BdC2d *, hs)->cr, x, y, w, h);
}
void bd_c2d_round_rect(uint64_t hs, float x, float y, float w, float h, float tl, float tr, float br, float bl) {
    if (!hs) return;
    if (w < 0.0f) { x += w; w = -w; }
    if (h < 0.0f) { y += h; h = -h; }
    if (w <= 0.0f || h <= 0.0f) return;
    double r0 = tl > 0 ? tl : 0, r1 = tr > 0 ? tr : 0, r2 = br > 0 ? br : 0, r3 = bl > 0 ? bl : 0;
    double sc = 1.0;
    if (r0 + r1 > w) sc = fmin(sc, w / (r0 + r1));
    if (r2 + r3 > w) sc = fmin(sc, w / (r2 + r3));
    if (r0 + r3 > h) sc = fmin(sc, h / (r0 + r3));
    if (r1 + r2 > h) sc = fmin(sc, h / (r1 + r2));
    r0 *= sc; r1 *= sc; r2 *= sc; r3 *= sc;
    cairo_t *cr = P(BdC2d *, hs)->cr;
    cairo_new_sub_path(cr);
    cairo_arc(cr, x + w - r1, y + r1, r1, -M_PI_2, 0.0);
    cairo_arc(cr, x + w - r2, y + h - r2, r2, 0.0, M_PI_2);
    cairo_arc(cr, x + r3, y + h - r3, r3, M_PI_2, M_PI);
    cairo_arc(cr, x + r0, y + r0, r0, M_PI, 1.5 * M_PI);
    cairo_close_path(cr);
}

void bd_c2d_fill(uint64_t hs, uint32_t evenodd) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr) return;
    cairo_set_fill_rule(s->cr, evenodd ? CAIRO_FILL_RULE_EVEN_ODD : CAIRO_FILL_RULE_WINDING);
    apply_fill(s);
    cairo_fill_preserve(s->cr);
    s->dirty = 1;
}
void bd_c2d_stroke(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr) return;
    apply_stroke(s);
    cairo_stroke_preserve(s->cr);
    s->dirty = 1;
}
void bd_c2d_clip(uint64_t hs, uint32_t evenodd) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr) return;
    cairo_set_fill_rule(s->cr, evenodd ? CAIRO_FILL_RULE_EVEN_ODD : CAIRO_FILL_RULE_WINDING);
    cairo_clip_preserve(s->cr);
}

void bd_c2d_set_fill_rgba(uint64_t hs, float r, float g, float b, float a) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    if (st->grad) { cairo_pattern_destroy(st->grad); st->grad = NULL; }
    st->fill[0] = r; st->fill[1] = g; st->fill[2] = b; st->fill[3] = a;
}
void bd_c2d_set_stroke_rgba(uint64_t hs, float r, float g, float b, float a) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    st->stroke[0] = r; st->stroke[1] = g; st->stroke[2] = b; st->stroke[3] = a;
}
static void add_stops(cairo_pattern_t *pat, const float *stops, size_t len, uint32_t count) {
    if (!pat || !stops || len < (size_t)count * 5u) return;
    for (uint32_t i = 0; i < count; i++) {
        cairo_pattern_add_color_stop_rgba(pat, stops[i*5+0], stops[i*5+1], stops[i*5+2], stops[i*5+3], stops[i*5+4]);
    }
}
void bd_c2d_set_fill_linear_grad(uint64_t hs, float x0, float y0, float x1, float y1,
                                 const float *stops, size_t stops_len, uint32_t count) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    if (st->grad) cairo_pattern_destroy(st->grad);
    st->grad = cairo_pattern_create_linear(x0, y0, x1, y1);
    add_stops(st->grad, stops, stops_len, count);
}
void bd_c2d_set_fill_radial_grad(uint64_t hs, float x0, float y0, float r0, float x1, float y1, float r1,
                                 const float *stops, size_t stops_len, uint32_t count) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    if (st->grad) cairo_pattern_destroy(st->grad);
    st->grad = cairo_pattern_create_radial(x0, y0, r0 > 0 ? r0 : 0, x1, y1, r1 > 0 ? r1 : 0);
    add_stops(st->grad, stops, stops_len, count);
}
void bd_c2d_set_line_width(uint64_t hs, float w) {
    if (hs && isfinite(w) && w > 0.0f) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].line_width = w;
}
void bd_c2d_set_line_cap(uint64_t hs, uint32_t cap) {
    if (hs) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].line_cap =
        cap == 1 ? CAIRO_LINE_CAP_ROUND : (cap == 2 ? CAIRO_LINE_CAP_SQUARE : CAIRO_LINE_CAP_BUTT);
}
void bd_c2d_set_line_join(uint64_t hs, uint32_t join) {
    if (hs) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].line_join =
        join == 1 ? CAIRO_LINE_JOIN_ROUND : (join == 2 ? CAIRO_LINE_JOIN_BEVEL : CAIRO_LINE_JOIN_MITER);
}
void bd_c2d_set_line_dash(uint64_t hs, float a, float b) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    st->has_dash = (a > 0.0f || b > 0.0f) ? 1 : 0;
    st->dash[0] = a > 0.0f ? a : 0.0; st->dash[1] = b > 0.0f ? b : 0.0;
}
void bd_c2d_set_line_dash_offset(uint64_t hs, float off) {
    if (hs && isfinite(off)) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].dash_offset = off;
}
void bd_c2d_set_global_alpha(uint64_t hs, float a) {
    if (!hs || !isfinite(a)) return;
    P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].alpha = a < 0 ? 0 : (a > 1 ? 1 : a);
}
void bd_c2d_set_composite(uint64_t hs, uint32_t op) {
    if (!hs) return;
    cairo_operator_t m = CAIRO_OPERATOR_OVER;
    switch (op) {
        case BD_C2D_COMP_SOURCE_IN:   m = CAIRO_OPERATOR_IN; break;
        case BD_C2D_COMP_SOURCE_OUT:  m = CAIRO_OPERATOR_OUT; break;
        case BD_C2D_COMP_SOURCE_ATOP: m = CAIRO_OPERATOR_ATOP; break;
        case BD_C2D_COMP_DEST_OVER:   m = CAIRO_OPERATOR_DEST_OVER; break;
        case BD_C2D_COMP_DEST_IN:     m = CAIRO_OPERATOR_DEST_IN; break;
        case BD_C2D_COMP_DEST_OUT:    m = CAIRO_OPERATOR_DEST_OUT; break;
        case BD_C2D_COMP_DEST_ATOP:   m = CAIRO_OPERATOR_DEST_ATOP; break;
        case BD_C2D_COMP_LIGHTER:     m = CAIRO_OPERATOR_ADD; break;
        case BD_C2D_COMP_COPY:        m = CAIRO_OPERATOR_SOURCE; break;
        case BD_C2D_COMP_XOR:         m = CAIRO_OPERATOR_XOR; break;
        case BD_C2D_COMP_MULTIPLY:    m = CAIRO_OPERATOR_MULTIPLY; break;
        case BD_C2D_COMP_SCREEN:      m = CAIRO_OPERATOR_SCREEN; break;
        case BD_C2D_COMP_OVERLAY:     m = CAIRO_OPERATOR_OVERLAY; break;
        case BD_C2D_COMP_DARKEN:      m = CAIRO_OPERATOR_DARKEN; break;
        case BD_C2D_COMP_LIGHTEN:     m = CAIRO_OPERATOR_LIGHTEN; break;
        case BD_C2D_COMP_DIFFERENCE:  m = CAIRO_OPERATOR_DIFFERENCE; break;
        default: break;
    }
    P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].op = m;
}
void bd_c2d_set_shadow(uint64_t hs, float blur, float ox, float oy, float r, float g, float b, float a) {
    // Optional drop-shadow hook; Bleed renders scene shadows in Dawn shaders.
    (void)hs; (void)blur; (void)ox; (void)oy; (void)r; (void)g; (void)b; (void)a;
}

void bd_c2d_put_rgba(uint64_t hs, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                     const uint8_t *rgba, size_t len) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->surf || !rgba || x >= s->w || y >= s->h) return;
    cairo_surface_flush(s->surf);
    uint8_t *data = cairo_image_surface_get_data(s->surf);
    int cs = cairo_image_surface_get_stride(s->surf);
    uint32_t cw = w > s->w - x ? s->w - x : w;
    uint32_t ch = h > s->h - y ? s->h - y : h;
    for (uint32_t row = 0; row < ch; row++) {
        uint8_t *dr = data + (size_t)(y + row) * (size_t)cs + (size_t)x * 4u;
        for (uint32_t col = 0; col < cw; col++) {
            size_t si = ((size_t)row * w + col) * 4u;
            if (si + 3u >= len) break;
            uint32_t r = rgba[si], g = rgba[si+1], b = rgba[si+2], a = rgba[si+3];
            dr[col*4+0] = (uint8_t)((b * a + 127u) / 255u);
            dr[col*4+1] = (uint8_t)((g * a + 127u) / 255u);
            dr[col*4+2] = (uint8_t)((r * a + 127u) / 255u);
            dr[col*4+3] = (uint8_t)a;
        }
    }
    cairo_surface_mark_dirty_rectangle(s->surf, (int)x, (int)y, (int)cw, (int)ch);
    s->dirty = 1;
}

void bd_c2d_draw_surface(uint64_t hdst, uint64_t hsrc, float dx, float dy, float dw, float dh) {
    BdC2d *dst = P(BdC2d *, hdst), *src = P(BdC2d *, hsrc);
    if (!dst || !src || !dst->cr || !src->surf || src->w == 0 || src->h == 0) return;
    cairo_surface_flush(src->surf);
    cairo_save(dst->cr);
    cairo_set_operator(dst->cr, dst->stack[dst->top].op);
    cairo_translate(dst->cr, dx, dy);
    cairo_scale(dst->cr, dw / (double)src->w, dh / (double)src->h);
    cairo_set_source_surface(dst->cr, src->surf, 0.0, 0.0);
    cairo_paint_with_alpha(dst->cr, dst->stack[dst->top].alpha);
    cairo_restore(dst->cr);
    dst->dirty = 1;
}

// Text is rasterized into transparent textures, often scaled again at present.
// LCD subpixel coverage creates colored fringes here; keep measurement and
// drawing on the same unhinted fractional advances.
static void configure_text(PangoContext *ctx) {
    cairo_font_options_t *options = cairo_font_options_create();
    cairo_font_options_set_antialias(options, CAIRO_ANTIALIAS_GRAY);
    cairo_font_options_set_hint_style(options, CAIRO_HINT_STYLE_NONE);
    cairo_font_options_set_hint_metrics(options, CAIRO_HINT_METRICS_OFF);
    pango_cairo_context_set_font_options(ctx, options);
    pango_context_set_round_glyph_positions(ctx, FALSE);
    cairo_font_options_destroy(options);
}

static void copy_axes(char *dst, const uint8_t *axes, size_t axes_len) {
    size_t n = axes ? (axes_len < BD_C2D_AXES_CAP - 1 ? axes_len : BD_C2D_AXES_CAP - 1) : 0;
    if (n) memcpy(dst, axes, n);
    dst[n] = '\0';
}

static PangoFontDescription *make_pango_desc(const char *families, float size_px, uint32_t weight, uint32_t flags,
                                             const char *axes) {
    char list[300];
    size_t j = 0;
    for (size_t i = 0; families && families[i] && j + 2 < sizeof(list); i++) {
        list[j++] = families[i] == '\n' ? ',' : families[i];
    }
    list[j] = '\0';
    PangoFontDescription *d = pango_font_description_new();
    pango_font_description_set_family(d, j > 0 ? list : "sans-serif");
    pango_font_description_set_weight(d, (PangoWeight)(weight >= 100 && weight <= 900 ? weight : 400));
    pango_font_description_set_style(d, (flags & BD_C2D_FONT_ITALIC) ? PANGO_STYLE_ITALIC : PANGO_STYLE_NORMAL);
    pango_font_description_set_variant(d, (flags & BD_C2D_FONT_SMALL_CAPS) ? PANGO_VARIANT_SMALL_CAPS : PANGO_VARIANT_NORMAL);
    double sz = (isfinite(size_px) && size_px > 0.25f) ? size_px : 12.0;
    pango_font_description_set_absolute_size(d, sz * PANGO_SCALE);
    if (axes && axes[0]) pango_font_description_set_variations(d, axes);
    return d;
}

static void apply_pango_attrs(PangoLayout *lay, double letter_spacing, const char *features) {
    if (fabs(letter_spacing) <= 1e-4 && (!features || !features[0])) {
        pango_layout_set_attributes(lay, NULL);
        return;
    }
    PangoAttrList *al = pango_attr_list_new();
    if (fabs(letter_spacing) > 1e-4) {
        pango_attr_list_insert(al, pango_attr_letter_spacing_new((int)llround(letter_spacing * PANGO_SCALE)));
    }
    if (features && features[0]) {
        pango_attr_list_insert(al, pango_attr_font_features_new(features));
    }
    pango_layout_set_attributes(lay, al);
    pango_attr_list_unref(al);
}

void bd_c2d_set_font(uint64_t hs, const uint8_t *families, size_t fam_len,
                     float size_px, uint32_t weight, uint32_t flags,
                     const uint8_t *features, size_t feat_len,
                     const uint8_t *axes, size_t axes_len) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    size_t fn = fam_len < sizeof(st->families) - 1 ? fam_len : sizeof(st->families) - 1;
    if (families && fn) memcpy(st->families, families, fn);
    st->families[fn] = '\0';
    st->font_size = size_px; st->font_weight = weight; st->font_flags = flags;
    if (features && feat_len > 0) {
        size_t tn = feat_len < sizeof(st->features) - 1 ? feat_len : sizeof(st->features) - 1;
        memcpy(st->features, features, tn);
        st->features[tn] = '\0';
    }
    copy_axes(st->axes, axes, axes_len);
}
void bd_c2d_set_font_features(uint64_t hs, const uint8_t *features, size_t feat_len) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    size_t tn = (features && feat_len) ? (feat_len < sizeof(st->features) - 1 ? feat_len : sizeof(st->features) - 1) : 0;
    if (tn) memcpy(st->features, features, tn);
    st->features[tn] = '\0';
}
void bd_c2d_set_text_align(uint64_t hs, uint32_t a) { if (hs) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].text_align = a; }
void bd_c2d_set_text_baseline(uint64_t hs, uint32_t b) { if (hs) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].text_baseline = b; }
void bd_c2d_set_letter_spacing(uint64_t hs, float px) { if (hs && isfinite(px)) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].letter_spacing = px; }

void bd_c2d_draw_text(uint64_t hs, const uint8_t *text, size_t len, float x, float y, uint32_t is_stroke) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->cr || !text || len == 0) return;
    C2dState *st = &s->stack[s->top];
    uint32_t gen = atomic_load_explicit(&g_fc_gen, memory_order_acquire);
    if (!s->lay || s->lay_gen != gen) {
        if (s->lay) g_object_unref(s->lay);
        sync_font_map(gen);
        s->lay = pango_cairo_create_layout(s->cr);
        configure_text(pango_layout_get_context(s->lay));
        pango_layout_set_single_paragraph_mode(s->lay, TRUE);
        s->lay_gen = gen;
    } else {
        pango_cairo_update_layout(s->cr, s->lay);
        configure_text(pango_layout_get_context(s->lay));
    }
    PangoLayout *lay = s->lay;
    PangoFontDescription *desc = make_pango_desc(st->families, st->font_size, st->font_weight, st->font_flags, st->axes);
    pango_layout_set_font_description(lay, desc);
    apply_pango_attrs(lay, st->letter_spacing, st->features);
    pango_layout_set_text(lay, (const char *)text, (int)len);
    PangoRectangle logical;
    pango_layout_get_extents(lay, NULL, &logical);
    double w = (double)logical.width / PANGO_SCALE;
    double base = (double)pango_layout_get_baseline(lay) / PANGO_SCALE;
    double h = (double)logical.height / PANGO_SCALE;
    double dx = x;
    if (st->text_align == BD_C2D_ALIGN_CENTER) dx -= w * 0.5;
    else if (st->text_align == BD_C2D_ALIGN_RIGHT) dx -= w;
    double dy = y - base;
    if (st->text_baseline == BD_C2D_BASE_TOP) dy = y;
    else if (st->text_baseline == BD_C2D_BASE_MIDDLE) dy = y - h * 0.5;
    else if (st->text_baseline == BD_C2D_BASE_BOTTOM) dy = y - h;

    cairo_path_t *saved = cairo_copy_path(s->cr);
    cairo_new_path(s->cr);
    cairo_move_to(s->cr, dx, dy);
    if (is_stroke) {
        apply_stroke(s);
        pango_cairo_layout_path(s->cr, lay);
        cairo_stroke(s->cr);
    } else {
        apply_fill(s);
        pango_cairo_show_layout(s->cr, lay);
    }
    cairo_new_path(s->cr);
    if (saved) { cairo_append_path(s->cr, saved); cairo_path_destroy(saved); }
    pango_font_description_free(desc);
    s->dirty = 1;
}

uint32_t bd_c2d_measure_run(const uint8_t *families, size_t fam_len,
                            float size_px, uint32_t weight, uint32_t flags,
                            const uint8_t *features, size_t feat_len,
                            const uint8_t *axes, size_t axes_len,
                            const uint8_t *text, size_t text_len,
                            float letter_spacing, uint8_t *out, size_t out_len) {
    if (!out || out_len < 12) return 0u;
    char fam[256], feat[128], var[BD_C2D_AXES_CAP];
    copy_axes(var, axes, axes_len);
    size_t fn = fam_len < sizeof(fam) - 1 ? fam_len : sizeof(fam) - 1;
    if (families && fn) memcpy(fam, families, fn);
    fam[fn] = '\0';
    size_t tn = feat_len < sizeof(feat) - 1 ? feat_len : sizeof(feat) - 1;
    if (features && tn) memcpy(feat, features, tn);
    feat[tn] = '\0';

    // Cache PangoContext/PangoLayout and per-font ascent/descent per thread;
    // pango_context_get_metrics dominates repeated measure_run calls on Linux.
    typedef struct MetricsSlot {
        uint32_t gen;
        uint32_t weight;
        uint32_t flags;
        uint32_t size_bits;
        float    ascent;
        float    descent;
        char     fam[256];
        char     var[BD_C2D_AXES_CAP];
    } MetricsSlot;
    enum { kMetricsSlots = 128 };
    static _Thread_local PangoContext *tl_pc = NULL;
    static _Thread_local PangoLayout  *tl_lay = NULL;
    static _Thread_local uint32_t      tl_gen = 0u;
    static _Thread_local MetricsSlot   tl_mc[kMetricsSlots];

    uint32_t gen = atomic_load_explicit(&g_fc_gen, memory_order_acquire);
    if (!tl_pc || !tl_lay || tl_gen != gen) {
        if (tl_lay) { g_object_unref(tl_lay); tl_lay = NULL; }
        if (tl_pc) { g_object_unref(tl_pc); tl_pc = NULL; }
        sync_font_map(gen);
        PangoFontMap *fm = pango_cairo_font_map_get_default();
        tl_pc = pango_font_map_create_context(fm);
        configure_text(tl_pc);
        tl_lay = pango_layout_new(tl_pc);
        pango_layout_set_single_paragraph_mode(tl_lay, TRUE);
        tl_gen = gen;
    }

    PangoFontDescription *desc = make_pango_desc(fam, size_px, weight, flags, var);
    uint32_t size_bits = 0u;
    memcpy(&size_bits, &size_px, sizeof(size_bits));
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < fn; i++) { h ^= (uint8_t)fam[i]; h *= 16777619u; }
    h = (h ^ size_bits) * 16777619u;
    h = (h ^ weight) * 16777619u;
    h = (h ^ flags) * 16777619u;
    for (size_t i = 0; var[i]; i++) { h ^= (uint8_t)var[i]; h *= 16777619u; }
    MetricsSlot *slot = &tl_mc[h & (kMetricsSlots - 1u)];
    float ascent = 0.0f, descent = 0.0f;
    if (slot->gen == gen && slot->size_bits == size_bits &&
        slot->weight == weight && slot->flags == flags &&
        strcmp(slot->fam, fam) == 0 && strcmp(slot->var, var) == 0) {
        ascent = slot->ascent;
        descent = slot->descent;
    } else {
        PangoFontMetrics *m = pango_context_get_metrics(tl_pc, desc, NULL);
        ascent = m ? (float)pango_font_metrics_get_ascent(m) / (float)PANGO_SCALE : size_px * 0.8f;
        descent = m ? (float)pango_font_metrics_get_descent(m) / (float)PANGO_SCALE : size_px * 0.2f;
        if (m) pango_font_metrics_unref(m);
        slot->gen = gen;
        slot->size_bits = size_bits;
        slot->weight = weight;
        slot->flags = flags;
        slot->ascent = ascent;
        slot->descent = descent;
        memcpy(slot->fam, fam, fn + 1u);
        strcpy(slot->var, var);
    }

    float width = 0.0f;
    if (text && text_len > 0) {
        pango_layout_set_font_description(tl_lay, desc);
        apply_pango_attrs(tl_lay, isfinite(letter_spacing) ? letter_spacing : 0.0, feat);
        pango_layout_set_text(tl_lay, (const char *)text, (int)text_len);
        PangoRectangle logical;
        pango_layout_get_extents(tl_lay, NULL, &logical);
        width = (float)logical.width / (float)PANGO_SCALE;
    }
    pango_font_description_free(desc);
    memcpy(out + 0, &width, 4);
    memcpy(out + 4, &ascent, 4);
    memcpy(out + 8, &descent, 4);
    return 12u;
}

static int app_font_count(FcConfig *cfg) {
    FcFontSet *fs = cfg ? FcConfigGetFonts(cfg, FcSetApplication) : NULL;
    return fs ? fs->nfont : 0;
}

// Downloaded fonts often carry another family name inside the file ("Martian
// Mono SemiExpanded" for "Martian Mono"). Adds `alias` as one more family name
// to the app fonts from index `first` on. Call with g_fc_mu held.
static void add_family_alias(FcConfig *cfg, int first, const uint8_t *alias, size_t alias_len) {
    if (!alias || alias_len == 0 || alias_len >= 256 || memchr(alias, ',', alias_len)) return;
    char name[256];
    memcpy(name, alias, alias_len);
    name[alias_len] = '\0';
    FcFontSet *fs = FcConfigGetFonts(cfg, FcSetApplication);
    if (!fs) return;
    for (int i = first; i < fs->nfont; i++) {
        FcPattern *pat = fs->fonts[i];
        FcChar8 *fam = NULL;
        int k = 0, known = 0;
        while (FcPatternGetString(pat, FC_FAMILY, k, &fam) == FcResultMatch) {
            if (FcStrCmpIgnoreCase(fam, (const FcChar8 *)name) == 0) { known = 1; break; }
            k++;
        }
        if (known) continue;
        // Family languages pair up with family names by index.
        FcChar8 *lang = NULL;
        int l = 0;
        while (FcPatternGetString(pat, FC_FAMILYLANG, l, &lang) == FcResultMatch) l++;
        if (FcPatternAddString(pat, FC_FAMILY, (const FcChar8 *)name) && l == k) {
            FcPatternAddString(pat, FC_FAMILYLANG, (const FcChar8 *)"en");
        }
    }
}

uint32_t bd_c2d_register_font_bytes(const uint8_t *alias, size_t alias_len,
                                    const uint8_t *data, size_t data_len) {
    if (!data || data_len < 4) return 0u;
    // Fontconfig opens the font again when shaping. Keep an anonymous backing
    // file alive for the process, without leaving font data on disk.
    int fd = memfd_create("bleed-font", MFD_CLOEXEC);
    if (fd < 0) return 0u;
    size_t n = 0;
    while (n < data_len) {
        ssize_t written = write(fd, data + n, data_len - n);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) { close(fd); return 0u; }
        n += (size_t)written;
    }
    char path[64];
    snprintf(path, sizeof(path), "/proc/self/fd/%d", fd);
    pthread_mutex_lock(&g_fc_mu);
    FcConfig *cfg = FcConfigGetCurrent();
    int first = app_font_count(cfg);
    FcBool ok = cfg ? FcConfigAppFontAddFile(cfg, (const FcChar8 *)path) : FcFalse;
    if (ok) {
        add_family_alias(cfg, first, alias, alias_len);
        uint32_t gen = atomic_fetch_add_explicit(&g_fc_gen, 1u, memory_order_release) + 1u;
        sync_font_map(gen);
    } else {
        close(fd);
    }
    pthread_mutex_unlock(&g_fc_mu);
    return ok ? 1u : 0u;
}

uint32_t bd_c2d_register_font_file(const uint8_t *alias, size_t alias_len,
                                   const uint8_t *path, size_t path_len) {
    if (!path || path_len == 0 || path_len >= 4096) return 0u;
    char cpath[4096];
    memcpy(cpath, path, path_len);
    cpath[path_len] = '\0';
    pthread_mutex_lock(&g_fc_mu);
    FcConfig *cfg = FcConfigGetCurrent();
    int first = app_font_count(cfg);
    FcBool ok = cfg ? FcConfigAppFontAddFile(cfg, (const FcChar8 *)cpath) : FcFalse;
    if (ok) {
        add_family_alias(cfg, first, alias, alias_len);
        uint32_t gen = atomic_fetch_add_explicit(&g_fc_gen, 1u, memory_order_release) + 1u;
        sync_font_map(gen);
    }
    pthread_mutex_unlock(&g_fc_mu);
    return ok ? 1u : 0u;
}

uint32_t bd_c2d_list_system_fonts(uint8_t *out, size_t out_len) {
    FcPattern *pat = FcPatternCreate();
    FcObjectSet *os = FcObjectSetBuild(FC_FAMILY, (char *)0);
    FcFontSet *fs = FcFontList(FcConfigGetCurrent(), pat, os);
    uint32_t total = 0;
    if (fs) {
        for (int i = 0; i < fs->nfont; i++) {
            FcChar8 *fam = NULL;
            if (FcPatternGetString(fs->fonts[i], FC_FAMILY, 0, &fam) != FcResultMatch || !fam) continue;
            size_t n = strlen((const char *)fam);
            if (out && (size_t)total + n + 1 <= out_len) {
                memcpy(out + total, fam, n);
                out[total + n] = '\n';
            }
            total += (uint32_t)(n + 1);
        }
        FcFontSetDestroy(fs);
    }
    FcObjectSetDestroy(os);
    FcPatternDestroy(pat);
    return total;
}
