// Windows Direct2D + DirectWrite + WIC implementation of c2d_abi.h.
// Because the Windows SDK d2d1.h and dwrite_3.h headers are C++-only,
// scripts/build-desktop.ps1 compiles this file with `clang++ -x c++ -std=c++20`
// into bd_c2d_win.lib and exports the flat `extern "C"` c2d_abi.h entry points.
#ifndef __cplusplus
#error "Compile c2d_win.c with clang++ -x c++ -std=c++20 (see scripts/build-desktop.ps1)"
#endif

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d2d1.h>
#include <dwrite_3.h>
#include <wincodec.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#include "c2d_abi.h"

using Microsoft::WRL::ComPtr;

namespace {

constexpr double kPi = 3.14159265358979323846;

std::mutex g_mu;
ComPtr<ID2D1Factory> g_d2d;
ComPtr<IDWriteFactory5> g_dw5;
ComPtr<IDWriteFactory6> g_dw6;
ComPtr<IDWriteFactory> g_dw;
ComPtr<IWICImagingFactory> g_wic;
ComPtr<IDWriteInMemoryFontFileLoader> g_mem_loader;
ComPtr<IDWriteFontSetBuilder1> g_font_set_builder;
ComPtr<IDWriteFontCollection1> g_custom_fonts;
ComPtr<IDWriteFontCollection> g_sys_fonts;

// DirectWrite files many variable fonts under another family name ("Inter
// Variable Text" for "Inter Variable"). Each alias keeps its own collection of
// the files registered under it.
struct AliasFonts {
    std::wstring alias;
    std::wstring family;
    ComPtr<IDWriteFontSetBuilder1> builder;
    ComPtr<IDWriteFontCollection> col;
};
std::vector<AliasFonts> g_alias_fonts;
uint32_t g_font_key_seq = 0;
std::atomic<uint32_t> g_font_gen{1u};
std::atomic<bool> g_factories_ready{false};

struct FmtCacheSlot {
    uint32_t gen = 0;
    uint32_t size_bits = 0;
    uint32_t weight = 0;
    uint32_t flags = 0;
    std::string families;
    std::string axes;
    ComPtr<IDWriteTextFormat> fmt;
};
constexpr size_t kFmtCacheSlots = 64;
FmtCacheSlot g_fmt_cache[kFmtCacheSlots];

// Initializes DirectWrite alone without touching COM apartment state so font
// registration can run before pkg/ui initializes STA COM for windowed mode.
bool ensure_dwrite_locked() {
    if (!g_dw) {
        if (FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                                       reinterpret_cast<IUnknown **>(g_dw.GetAddressOf())))) return false;
        (void)g_dw.As(&g_dw5);
        (void)g_dw.As(&g_dw6);
        if (g_dw5 && SUCCEEDED(g_dw5->CreateInMemoryFontFileLoader(&g_mem_loader))) {
            (void)g_dw5->RegisterFontFileLoader(g_mem_loader.Get());
            (void)g_dw5->CreateFontSetBuilder(&g_font_set_builder);
        }
    }
    return true;
}

bool ensure_dwrite() {
    if (g_factories_ready.load(std::memory_order_acquire)) return true;
    std::lock_guard<std::mutex> lk(g_mu);
    return ensure_dwrite_locked();
}

bool ensure_factories() {
    if (g_factories_ready.load(std::memory_order_acquire)) return true;
    std::lock_guard<std::mutex> lk(g_mu);
    if (!g_d2d) {
        if (FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, g_d2d.GetAddressOf()))) return false;
    }
    if (!ensure_dwrite_locked()) return false;
    if (!g_wic) {
        (void)CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                    IID_PPV_ARGS(&g_wic)))) return false;
    }
    if (!g_sys_fonts && g_dw) {
        (void)g_dw->GetSystemFontCollection(&g_sys_fonts, FALSE);
    }
    g_factories_ready.store(true, std::memory_order_release);
    return true;
}

std::wstring utf8_to_wide(const uint8_t *s, size_t n) {
    if (!s || n == 0) return {};
    int need = MultiByteToWideChar(CP_UTF8, 0, reinterpret_cast<const char *>(s), static_cast<int>(n), nullptr, 0);
    if (need <= 0) return {};
    std::wstring out(static_cast<size_t>(need), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, reinterpret_cast<const char *>(s), static_cast<int>(n), out.data(), need);
    return out;
}

std::string wide_to_utf8(const std::wstring &w) {
    if (w.empty()) return {};
    int need = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (need <= 0) return {};
    std::string out(static_cast<size_t>(need), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), need, nullptr, nullptr);
    return out;
}

struct State {
    D2D1_MATRIX_3X2_F ctm = D2D1::Matrix3x2F::Identity();
    D2D1_COLOR_F fill = D2D1::ColorF(0, 0, 0, 1);
    D2D1_COLOR_F stroke = D2D1::ColorF(0, 0, 0, 1);
    ComPtr<ID2D1Brush> grad;
    float line_width = 1.0f;
    D2D1_CAP_STYLE cap = D2D1_CAP_STYLE_FLAT;
    D2D1_LINE_JOIN join = D2D1_LINE_JOIN_MITER;
    float dash[2] = { 0.0f, 0.0f };
    bool has_dash = false;
    float dash_offset = 0.0f;
    float alpha = 1.0f;
    uint32_t align = BD_C2D_ALIGN_LEFT;
    uint32_t baseline = BD_C2D_BASE_ALPHABETIC;
    float letter_spacing = 0.0f;
    std::string families = "Segoe UI";
    std::string features;
    std::string axes;
    float font_size = 10.0f;
    uint32_t font_weight = 400u;
    uint32_t font_flags = 0u;
    uint32_t composite = BD_C2D_COMP_SOURCE_OVER;
    size_t clip_depth = 0;
};

// Input and output are premultiplied BGRA. Keep the products at 16-bit
// precision until both Porter-Duff contributions have been added.
void composite_pixel(BYTE *src, const BYTE *dst, uint32_t op, int coverage) {
    const int a = src[3], b = dst[3];
    int fs = 255, fd = 255 - a;
    switch (op) {
        case BD_C2D_COMP_SOURCE_IN:   fs = b; fd = 0; break;
        case BD_C2D_COMP_SOURCE_OUT:  fs = 255 - b; fd = 0; break;
        case BD_C2D_COMP_SOURCE_ATOP: fs = b; break;
        case BD_C2D_COMP_DEST_OVER:   fs = 255 - b; fd = 255; break;
        case BD_C2D_COMP_DEST_IN:     fs = 0; fd = a; break;
        case BD_C2D_COMP_DEST_OUT:    fs = 0; break;
        case BD_C2D_COMP_DEST_ATOP:   fs = 255 - b; fd = a; break;
        case BD_C2D_COMP_LIGHTER:     fd = 255; break;
        case BD_C2D_COMP_COPY:        fd = 0; break;
        case BD_C2D_COMP_XOR:         fs = 255 - b; break;
    }
    for (int ch = 0; ch < 4; ++ch) {
        const int s = src[ch], d = dst[ch];
        int v = s * fs + d * fd;
        if (ch < 3 && op >= BD_C2D_COMP_MULTIPLY) {
            v = s * (255 - b) + d * (255 - a);
            switch (op) {
                case BD_C2D_COMP_MULTIPLY:   v += s * d; break;
                case BD_C2D_COMP_SCREEN:     v += s * b + d * a - s * d; break;
                case BD_C2D_COMP_OVERLAY:    v += 2*d <= b ? 2*s*d : a*b - 2*(a-s)*(b-d); break;
                case BD_C2D_COMP_DARKEN:     v += std::min(s * b, d * a); break;
                case BD_C2D_COMP_LIGHTEN:    v += std::max(s * b, d * a); break;
                case BD_C2D_COMP_DIFFERENCE: v += std::abs(s * b - d * a); break;
            }
        }
        const int c = std::clamp((v + 127) / 255, 0, 255);
        src[ch] = BYTE((c * coverage + d * (255 - coverage) + 127) / 255);
    }
}

struct BdC2d {
    uint32_t w = 0, h = 0, stride = 0;
    uint32_t active_w = 0, active_h = 0;
    ComPtr<IWICBitmap> bmp;
    ComPtr<IWICBitmapLock> read_lock;
    uint32_t read_stride = 0;
    ComPtr<ID2D1RenderTarget> rt;
    ComPtr<ID2D1PathGeometry> geom;
    ComPtr<ID2D1GeometrySink> sink;
    bool fig_open = false;
    bool sink_closed = true;
    bool drawing = false;
    bool dirty = true;
    bool freshly_cleared = false;
    uint8_t *rgba = nullptr;
    size_t rgba_cap = 0;

    ~BdC2d() { read_lock.Reset(); std::free(rgba); }
    void unlock_read() { read_lock.Reset(); read_stride = 0; }
    bool ensure_rgba() {
        size_t need = static_cast<size_t>(stride) * h;
        if (need <= rgba_cap) return true;
        auto *np = static_cast<uint8_t *>(std::malloc(need));
        if (!np) return false;
        std::free(rgba);
        rgba = np;
        rgba_cap = need;
        dirty = true;
        return true;
    }
    std::vector<State> stack;
    // Transparent layers composite over existing pixels when popped. A clear
    // inside such a layer cannot erase the reused scratch bitmap underneath.
    // Use native axis-aligned clips for pixel-aligned rectangular paths.
    struct Clip {
        ComPtr<ID2D1Geometry> mask;
        D2D1_RECT_F rect{};
        void push(ID2D1RenderTarget *target) const {
            if (mask) target->PushLayer(D2D1::LayerParameters(D2D1::InfiniteRect(), mask.Get()), nullptr);
            else target->PushAxisAlignedClip(rect, D2D1_ANTIALIAS_MODE_ALIASED);
        }
        void pop(ID2D1RenderTarget *target) const {
            if (mask) target->PopLayer();
            else target->PopAxisAlignedClip();
        }
    };
    std::vector<Clip> clips;
    bool rect_path = false;

    State &st() { return stack.back(); }

    void push_clips() {
        rt->SetTransform(D2D1::Matrix3x2F::Identity());
        for (const auto &clip : clips) clip.push(rt.Get());
    }
    void pop_clips() {
        for (auto it = clips.rbegin(); it != clips.rend(); ++it) it->pop(rt.Get());
    }
    void begin_draw() {
        unlock_read();
        if (!drawing && rt) { rt->BeginDraw(); push_clips(); drawing = true; }
    }
    void end_draw() {
        if (drawing && rt) { pop_clips(); (void)rt->EndDraw(); drawing = false; }
    }
    // WIC render targets only support source-over. For the other operations,
    // rasterize one isolated source, combine premultiplied channels, and apply
    // clip coverage to the result (even transparent source pixels can erase).
    template<class Draw> void paint(Draw draw) { paint(draw, st().composite); }
    template<class Draw> void paint(Draw draw, uint32_t op) {
        dirty = true;
        freshly_cleared = false;
        if (op == BD_C2D_COMP_SOURCE_OVER) {
            begin_draw();
            draw();
            return;
        }
        end_draw();
        unlock_read();
        size_t total = static_cast<size_t>(stride) * h;
        if (!ensure_rgba()) return;
        if (FAILED(bmp->CopyPixels(nullptr, stride, UINT(total), rgba))) return;
        std::vector<uint8_t> mask;
        if (!clips.empty()) {
            mask.resize(total);
            ComPtr<ID2D1SolidColorBrush> white;
            if (FAILED(rt->CreateSolidColorBrush(D2D1::ColorF(1, 1, 1, 1), &white))) return;
            rt->BeginDraw();
            rt->Clear(D2D1::ColorF(0, 0, 0, 0));
            push_clips();
            rt->FillRectangle(D2D1::RectF(0, 0, float(w), float(h)), white.Get());
            pop_clips();
            if (FAILED(rt->EndDraw()) || FAILED(bmp->CopyPixels(nullptr, stride, UINT(mask.size()), mask.data()))) return;
        }
        rt->BeginDraw();
        rt->Clear(D2D1::ColorF(0, 0, 0, 0));
        draw();
        HRESULT hr = rt->EndDraw();
        ComPtr<IWICBitmapLock> lock;
        if (FAILED(bmp->Lock(nullptr, WICBitmapLockRead | WICBitmapLockWrite, &lock))) return;
        UINT pitch, len;
        BYTE *data = nullptr;
        if (FAILED(lock->GetStride(&pitch)) || FAILED(lock->GetDataPointer(&len, &data))) return;
        for (uint32_t y = 0; y < h; ++y) {
            BYTE *row = data + size_t(y) * pitch;
            size_t start = size_t(y) * stride;
            if (FAILED(hr)) { std::memcpy(row, rgba + start, stride); continue; }
            for (uint32_t x = 0; x < stride; x += 4) {
                const BYTE *dst = rgba + start + x;
                int coverage = mask.empty() ? 255 : mask[start + x + 3];
                composite_pixel(row + x, dst, op, coverage);
            }
        }
    }
    void close_sink() {
        if (sink && !sink_closed) {
            if (fig_open) { sink->EndFigure(D2D1_FIGURE_END_OPEN); fig_open = false; }
            (void)sink->Close();
            sink_closed = true;
            sink.Reset();
        }
    }
    void ensure_sink() {
        rect_path = false;
        if (sink) return;
        ComPtr<ID2D1PathGeometry> path;
        if (FAILED(g_d2d->CreatePathGeometry(&path)) || FAILED(path->Open(&sink))) return;
        sink->SetFillMode(D2D1_FILL_MODE_WINDING);
        // A previous fill or stroke finalized the path. Retain its subpaths.
        if (geom) geom->Stream(sink.Get());
        geom = path;
        sink_closed = false;
        fig_open = false;
    }
    ComPtr<ID2D1Geometry> fill_geometry(bool evenodd) {
        close_sink();
        if (!geom || !evenodd) return geom;
        // SetFillMode must precede BeginFigure; a group can apply the requested
        // rule to the same immutable path without changing later fills.
        ID2D1Geometry *path = geom.Get();
        ComPtr<ID2D1GeometryGroup> group;
        g_d2d->CreateGeometryGroup(D2D1_FILL_MODE_ALTERNATE, &path, 1, &group);
        return group;
    }
    D2D1_POINT_2F xf(float x, float y) {
        return D2D1::Matrix3x2F::ReinterpretBaseType(&st().ctm)->TransformPoint(D2D1::Point2F(x, y));
    }
    ComPtr<ID2D1Brush> make_fill_brush() {
        if (st().grad) {
            st().grad->SetOpacity(st().alpha);
            st().grad->SetTransform(st().ctm);
            return st().grad;
        }
        D2D1_COLOR_F c = st().fill;
        c.a *= st().alpha;
        ComPtr<ID2D1SolidColorBrush> b;
        rt->CreateSolidColorBrush(c, &b);
        return b;
    }
    ComPtr<ID2D1SolidColorBrush> make_stroke_brush() {
        D2D1_COLOR_F c = st().stroke;
        c.a *= st().alpha;
        ComPtr<ID2D1SolidColorBrush> b;
        rt->CreateSolidColorBrush(c, &b);
        return b;
    }
    ComPtr<ID2D1StrokeStyle> make_stroke_style() {
        D2D1_STROKE_STYLE_PROPERTIES p = D2D1::StrokeStyleProperties(
            st().cap, st().cap, st().cap, st().join, 10.0f,
            st().has_dash ? D2D1_DASH_STYLE_CUSTOM : D2D1_DASH_STYLE_SOLID,
            st().dash_offset / std::max(0.001f, st().line_width));
        float d[2] = { st().dash[0] / std::max(0.001f, st().line_width),
                       st().dash[1] / std::max(0.001f, st().line_width) };
        ComPtr<ID2D1StrokeStyle> ss;
        g_d2d->CreateStrokeStyle(&p, st().has_dash ? d : nullptr, st().has_dash ? 2 : 0, &ss);
        return ss;
    }
    bool rebuild(uint32_t nw, uint32_t nh) {
        if (!ensure_factories()) return false;
        nw = std::max(1u, nw); nh = std::max(1u, nh);
        if (nw > 16384u || nh > 16384u) return false;
        end_draw(); unlock_read(); clips.clear();
        close_sink(); geom.Reset(); rt.Reset(); bmp.Reset();
        if (FAILED(g_wic->CreateBitmap(nw, nh, GUID_WICPixelFormat32bppPBGRA, WICBitmapCacheOnLoad, &bmp))) return false;
        D2D1_RENDER_TARGET_PROPERTIES rtp = D2D1::RenderTargetProperties(
            D2D1_RENDER_TARGET_TYPE_DEFAULT,
            D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED),
            96.0f, 96.0f);
        if (FAILED(g_d2d->CreateWicBitmapRenderTarget(bmp.Get(), &rtp, &rt))) return false;
        rt->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        w = nw; h = nh; stride = nw * 4u;
        active_w = nw; active_h = nh;
        stack.clear();
        stack.emplace_back();
        begin_draw();
        rt->Clear(D2D1::ColorF(0, 0, 0, 0));
        dirty = true;
        freshly_cleared = true;
        return true;
    }
};

// Applies explicit axis values over the ones `fmt` was created with. Only axes
// the matched face can vary are passed on, so a static face keeps its weight.
// Needs DirectWrite's variable-font interfaces; older systems keep the plain format.
void apply_var_axes(IDWriteTextFormat *fmt, const std::string &axes) {
    if (axes.empty()) return;
    ComPtr<IDWriteTextFormat3> fmt3;
    if (FAILED(fmt->QueryInterface(IID_PPV_ARGS(&fmt3)))) return;
    ComPtr<IDWriteFontCollection> col;
    if (FAILED(fmt->GetFontCollection(&col)) || !col) return;
    std::wstring name(fmt->GetFontFamilyNameLength() + 1, L'\0');
    if (FAILED(fmt->GetFontFamilyName(name.data(), static_cast<UINT32>(name.size())))) return;
    UINT32 idx = 0; BOOL exists = FALSE;
    if (FAILED(col->FindFamilyName(name.c_str(), &idx, &exists)) || !exists) return;
    ComPtr<IDWriteFontFamily> fam;
    ComPtr<IDWriteFont> font;
    ComPtr<IDWriteFontFace> face;
    ComPtr<IDWriteFontFace5> face5;
    ComPtr<IDWriteFontResource> res;
    if (FAILED(col->GetFontFamily(idx, &fam)) ||
        FAILED(fam->GetFirstMatchingFont(fmt->GetFontWeight(), fmt->GetFontStretch(), fmt->GetFontStyle(), &font)) ||
        FAILED(font->CreateFontFace(&face)) || FAILED(face.As(&face5)) || !face5->HasVariations() ||
        FAILED(face5->GetFontResource(&res))) return;
    std::vector<DWRITE_FONT_AXIS_RANGE> ranges(res->GetFontAxisCount());
    if (ranges.empty() || FAILED(res->GetFontAxisRanges(ranges.data(), static_cast<UINT32>(ranges.size())))) return;

    std::vector<DWRITE_FONT_AXIS_VALUE> vals;
    const uint8_t *src = reinterpret_cast<const uint8_t *>(axes.data());
    size_t pos = 0;
    uint32_t tag = 0;
    double val = 0.0;
    for (int n = 0; n < BD_C2D_MAX_AXES && bd_c2d_next_axis(src, axes.size(), &pos, &tag, &val); n++) {
        DWRITE_FONT_AXIS_TAG t = DWRITE_MAKE_FONT_AXIS_TAG((tag >> 24) & 0xff, (tag >> 16) & 0xff, (tag >> 8) & 0xff, tag & 0xff);
        for (const DWRITE_FONT_AXIS_RANGE &r : ranges) {
            if (r.axisTag != t || r.maxValue <= r.minValue) continue;
            vals.push_back(DWRITE_FONT_AXIS_VALUE{ t, std::clamp(static_cast<FLOAT>(val), r.minValue, r.maxValue) });
            if (t == DWRITE_FONT_AXIS_TAG_OPTICAL_SIZE) (void)fmt3->SetAutomaticFontAxes(DWRITE_AUTOMATIC_FONT_AXES_NONE);
            break;
        }
    }
    if (!vals.empty()) (void)fmt3->SetFontAxisValues(vals.data(), static_cast<UINT32>(vals.size()));
}

ComPtr<IDWriteTextFormat> make_text_format(const std::string &families, float size_px, uint32_t weight, uint32_t flags,
                                           const std::string &axes) {
    if (!ensure_factories()) return nullptr;
    uint32_t gen = g_font_gen.load(std::memory_order_acquire);
    uint32_t size_bits = 0;
    std::memcpy(&size_bits, &size_px, sizeof(size_bits));
    uint32_t hv = 2166136261u;
    for (unsigned char ch : families) { hv ^= ch; hv *= 16777619u; }
    hv = (hv ^ size_bits) * 16777619u;
    hv = (hv ^ weight) * 16777619u;
    hv = (hv ^ flags) * 16777619u;
    for (unsigned char ch : axes) { hv ^= ch; hv *= 16777619u; }
    size_t slot_ix = hv & (kFmtCacheSlots - 1u);
    {
        std::lock_guard<std::mutex> lk(g_mu);
        FmtCacheSlot &cs = g_fmt_cache[slot_ix];
        if (cs.fmt && cs.gen == gen && cs.size_bits == size_bits &&
            cs.weight == weight && cs.flags == flags && cs.families == families && cs.axes == axes) {
            return cs.fmt;
        }
    }
    IDWriteFontCollection *sys_col = g_sys_fonts.Get();
    IDWriteFontCollection *chosen_col = nullptr;
    std::wstring chosen = L"Segoe UI";
    size_t i = 0;
    while (i < families.size()) {
        size_t nl = families.find('\n', i);
        std::string f = families.substr(i, nl == std::string::npos ? std::string::npos : nl - i);
        i = nl == std::string::npos ? families.size() : nl + 1;
        if (f.empty()) continue;
        std::wstring wf = utf8_to_wide(reinterpret_cast<const uint8_t *>(f.data()), f.size());
        if (f == "sans-serif" || f == "ui-sans-serif" || f == "system-ui") { chosen = L"Segoe UI"; break; }
        if (f == "monospace" || f == "ui-monospace") { chosen = L"Consolas"; break; }
        if (f == "serif" || f == "ui-serif") { chosen = L"Georgia"; break; }
        UINT32 idx = 0; BOOL exists = FALSE;
        {
            std::lock_guard<std::mutex> lk(g_mu);
            if (g_custom_fonts && SUCCEEDED(g_custom_fonts->FindFamilyName(wf.c_str(), &idx, &exists)) && exists) {
                chosen = wf; chosen_col = g_custom_fonts.Get(); break;
            }
            for (const AliasFonts &af : g_alias_fonts) {
                if (af.col && CompareStringOrdinal(af.alias.c_str(), -1, wf.c_str(), -1, TRUE) == CSTR_EQUAL) {
                    chosen = af.family; chosen_col = af.col.Get(); break;
                }
            }
            if (chosen_col) break;
        }
        if (sys_col && SUCCEEDED(sys_col->FindFamilyName(wf.c_str(), &idx, &exists)) && exists) {
            chosen = wf; chosen_col = nullptr; break;
        }
    }
    DWRITE_FONT_WEIGHT dw = static_cast<DWRITE_FONT_WEIGHT>(std::clamp(weight, 100u, 900u));
    DWRITE_FONT_STYLE ds = (flags & BD_C2D_FONT_ITALIC) ? DWRITE_FONT_STYLE_ITALIC : DWRITE_FONT_STYLE_NORMAL;
    float sz = (std::isfinite(size_px) && size_px > 0.25f) ? size_px : 12.0f;
    ComPtr<IDWriteTextFormat> fmt;
    (void)g_dw->CreateTextFormat(chosen.c_str(), chosen_col, dw, ds, DWRITE_FONT_STRETCH_NORMAL, sz, L"en-us", &fmt);
    if (fmt) {
        fmt->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
        apply_var_axes(fmt.Get(), axes);
        std::lock_guard<std::mutex> lk(g_mu);
        FmtCacheSlot &cs = g_fmt_cache[slot_ix];
        cs.gen = gen;
        cs.size_bits = size_bits;
        cs.weight = weight;
        cs.flags = flags;
        cs.families = families;
        cs.axes = axes;
        cs.fmt = fmt;
    }
    return fmt;
}

ComPtr<IDWriteTextLayout> make_layout(IDWriteTextFormat *fmt, const std::wstring &ws, float ls, const std::string &features) {
    ComPtr<IDWriteTextLayout> lay;
    if (FAILED(g_dw->CreateTextLayout(ws.c_str(), static_cast<UINT32>(ws.size()), fmt, 1e6f, 1e6f, &lay))) return nullptr;
    DWRITE_TEXT_RANGE all = { 0, static_cast<UINT32>(ws.size()) };
    if (std::fabs(ls) > 1e-4f) {
        ComPtr<IDWriteTextLayout1> lay1;
        if (SUCCEEDED(lay.As(&lay1))) (void)lay1->SetCharacterSpacing(0.0f, ls, 0.0f, all);
    }
    if (!features.empty()) {
        ComPtr<IDWriteTypography> typo;
        if (SUCCEEDED(g_dw->CreateTypography(&typo))) {
            size_t i = 0;
            while (i < features.size()) {
                size_t c = features.find(',', i);
                std::string tok = features.substr(i, c == std::string::npos ? std::string::npos : c - i);
                i = c == std::string::npos ? features.size() : c + 1;
                if (tok.size() >= 4) {
                    UINT32 val = 1;
                    if (tok.size() >= 6 && tok[4] == '=') val = static_cast<UINT32>(std::atoi(tok.c_str() + 5));
                    DWRITE_FONT_FEATURE ff = {
                        static_cast<DWRITE_FONT_FEATURE_TAG>(DWRITE_MAKE_OPENTYPE_TAG(tok[0], tok[1], tok[2], tok[3])),
                        val,
                    };
                    (void)typo->AddFontFeature(ff);
                }
            }
            (void)lay->SetTypography(typo.Get(), all);
        }
    }
    return lay;
}

inline BdC2d *S(uint64_t h) { return reinterpret_cast<BdC2d *>(static_cast<uintptr_t>(h)); }
inline uint64_t H(const void *p) { return static_cast<uint64_t>(reinterpret_cast<uintptr_t>(p)); }

} // namespace

extern "C" {

uint64_t bd_c2d_create(uint32_t w, uint32_t h) {
    auto *s = new BdC2d();
    if (!s->rebuild(w, h)) { delete s; return 0; }
    return H(s);
}
void bd_c2d_destroy(uint64_t hs) {
    if (auto *s = S(hs)) { s->end_draw(); delete s; }
}
uint32_t bd_c2d_resize(uint64_t hs, uint32_t w, uint32_t h, uint32_t grow_only) {
    auto *s = S(hs); if (!s) return 0u;
    if (grow_only) {
        if (s->w >= w && s->h >= h && s->rt) {
            if (w > s->active_w || h > s->active_h) s->dirty = true;
            s->active_w = w; s->active_h = h;
            return 1u;
        }
        if (!s->rebuild(std::max(s->w, w), std::max(s->h, h))) return 0u;
        s->active_w = w; s->active_h = h;
        return 1u;
    }
    if (s->w == w && s->h == h && s->rt) {
        if (w > s->active_w || h > s->active_h) s->dirty = true;
        s->active_w = w; s->active_h = h;
        return 1u;
    }
    return s->rebuild(w, h) ? 1u : 0u;
}
void bd_c2d_reset_state(uint64_t hs) {
    auto *s = S(hs); if (!s) return;
    s->end_draw(); s->clips.clear(); s->close_sink(); s->geom.Reset();
    s->stack.clear(); s->stack.emplace_back();
}
uint32_t bd_c2d_width(uint64_t hs) { return hs ? S(hs)->w : 0u; }
uint32_t bd_c2d_height(uint64_t hs) { return hs ? S(hs)->h : 0u; }
uint32_t bd_c2d_stride(uint64_t hs) { return hs ? S(hs)->stride : 0u; }
uint64_t bd_c2d_pixels_ptr(uint64_t hs) {
    auto *s = S(hs); if (!s || !s->bmp) return 0;
    s->end_draw();
    s->unlock_read();
    if (!s->ensure_rgba()) return 0;
    if (s->dirty) {
        uint32_t sw = (s->active_w > 0 && s->active_w <= s->w) ? s->active_w : s->w;
        uint32_t sh = (s->active_h > 0 && s->active_h <= s->h) ? s->active_h : s->h;
        WICRect rc = { 0, 0, static_cast<INT>(sw), static_cast<INT>(sh) };
        ComPtr<IWICBitmapLock> lock;
        UINT pitch = 0, len = 0;
        BYTE *src = nullptr;
        if (SUCCEEDED(s->bmp->Lock(&rc, WICBitmapLockRead, &lock)) &&
            SUCCEEDED(lock->GetStride(&pitch)) &&
            SUCCEEDED(lock->GetDataPointer(&len, &src)) && src) {
            for (uint32_t y = 0; y < sh; y++) {
                const auto *sr = reinterpret_cast<const uint32_t *>(src + static_cast<size_t>(y) * pitch);
                auto *dr = reinterpret_cast<uint32_t *>(s->rgba + static_cast<size_t>(y) * s->stride);
                for (uint32_t x = 0; x < sw; x++) {
                    uint32_t px = sr[x];
                    dr[x] = (px & 0xFF00FF00u) | ((px & 0x00FF0000u) >> 16) | ((px & 0x000000FFu) << 16);
                }
            }
        }
        s->dirty = false;
    }
    return H(s->rgba);
}
uint32_t bd_c2d_native_is_bgra(void) { return 1u; }
uint64_t bd_c2d_pixels_ptr_native(uint64_t hs) {
    auto *s = S(hs); if (!s || !s->bmp) return 0;
    s->end_draw();
    s->unlock_read();
    WICRect rc = { 0, 0, static_cast<INT>(s->w), static_cast<INT>(s->h) };
    ComPtr<IWICBitmapLock> lock;
    UINT pitch = 0, len = 0;
    BYTE *src = nullptr;
    if (FAILED(s->bmp->Lock(&rc, WICBitmapLockRead, &lock)) ||
        FAILED(lock->GetStride(&pitch)) ||
        FAILED(lock->GetDataPointer(&len, &src)) || !src) {
        return 0;
    }
    s->read_lock = std::move(lock);
    s->read_stride = static_cast<uint32_t>(pitch);
    return H(src);
}
uint32_t bd_c2d_native_stride(uint64_t hs) {
    auto *s = S(hs);
    if (!s) return 0u;
    return s->read_stride ? s->read_stride : s->stride;
}
void bd_c2d_pixels_unlock(uint64_t hs) {
    if (auto *s = S(hs)) s->unlock_read();
}
void bd_c2d_save(uint64_t hs) {
    auto *s = S(hs); if (!s || s->stack.size() >= 64) return;
    State cp = s->st(); cp.clip_depth = s->clips.size(); s->stack.push_back(std::move(cp));
}
void bd_c2d_restore(uint64_t hs) {
    auto *s = S(hs); if (!s || s->stack.size() <= 1) return;
    while (s->clips.size() > s->st().clip_depth) {
        if (s->drawing) s->clips.back().pop(s->rt.Get());
        s->clips.pop_back();
    }
    s->stack.pop_back();
}
void bd_c2d_translate(uint64_t hs, float tx, float ty) { if (auto *s = S(hs)) s->st().ctm = D2D1::Matrix3x2F::Translation(tx, ty) * s->st().ctm; }
void bd_c2d_rotate(uint64_t hs, float rad) { if (auto *s = S(hs)) s->st().ctm = D2D1::Matrix3x2F::Rotation(rad * static_cast<float>(180.0 / kPi)) * s->st().ctm; }
void bd_c2d_scale(uint64_t hs, float sx, float sy) { if (auto *s = S(hs)) s->st().ctm = D2D1::Matrix3x2F::Scale(sx, sy) * s->st().ctm; }
void bd_c2d_transform(uint64_t hs, float a, float b, float c, float d, float e, float f) { if (auto *s = S(hs)) s->st().ctm = D2D1::Matrix3x2F(a, b, c, d, e, f) * s->st().ctm; }
void bd_c2d_set_transform(uint64_t hs, float a, float b, float c, float d, float e, float f) { if (auto *s = S(hs)) s->st().ctm = D2D1::Matrix3x2F(a, b, c, d, e, f); }

void bd_c2d_clear_rect(uint64_t hs, float x, float y, float w, float h) {
    auto *s = S(hs); if (!s || !s->rt) return;
    if (!w || !h || s->freshly_cleared) return;
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    const auto &m = s->st().ctm;
    auto rect = D2D1::RectF(x, y, x + w, y + h);
    if (m._12 || m._21 || std::any_of(s->clips.begin(), s->clips.end(),
                                      [](const auto &clip) { return clip.mask != nullptr; })) {
        // Apply the clip mask to a destination-out operation on the actual
        // bitmap. clearRect ignores the current brush, opacity and blend mode.
        ComPtr<ID2D1SolidColorBrush> erase;
        if (FAILED(s->rt->CreateSolidColorBrush(D2D1::ColorF(1, 1, 1, 1), &erase))) return;
        s->paint([&] {
            s->rt->SetTransform(m);
            s->rt->FillRectangle(rect, erase.Get());
        }, BD_C2D_COMP_DEST_OUT);
        return;
    }
    s->begin_draw();
    s->rt->SetTransform(m);
    s->rt->PushAxisAlignedClip(rect, D2D1_ANTIALIAS_MODE_ALIASED);
    s->rt->Clear(D2D1::ColorF(0, 0, 0, 0));
    s->rt->PopAxisAlignedClip();
    s->dirty = true;
}
void bd_c2d_fill_rect(uint64_t hs, float x, float y, float w, float h) {
    auto *s = S(hs); if (!s || !s->rt) return;
    s->paint([&] {
        s->rt->SetTransform(s->st().ctm);
        if (auto b = s->make_fill_brush()) s->rt->FillRectangle(D2D1::RectF(x, y, x + w, y + h), b.Get());
    });
}
void bd_c2d_stroke_rect(uint64_t hs, float x, float y, float w, float h) {
    auto *s = S(hs); if (!s || !s->rt) return;
    s->paint([&] {
        s->rt->SetTransform(s->st().ctm);
        auto b = s->make_stroke_brush(); auto ss = s->make_stroke_style();
        if (b) s->rt->DrawRectangle(D2D1::RectF(x, y, x + w, y + h), b.Get(), s->st().line_width, ss.Get());
    });
}
void bd_c2d_begin_path(uint64_t hs) { auto *s = S(hs); if (!s) return; s->close_sink(); s->geom.Reset(); }
void bd_c2d_close_path(uint64_t hs) { auto *s = S(hs); if (s && s->sink && s->fig_open) { s->sink->EndFigure(D2D1_FIGURE_END_CLOSED); s->fig_open = false; } }
void bd_c2d_move_to(uint64_t hs, float x, float y) {
    auto *s = S(hs); if (!s) return; s->ensure_sink(); if (!s->sink) return;
    if (s->fig_open) s->sink->EndFigure(D2D1_FIGURE_END_OPEN);
    s->sink->BeginFigure(s->xf(x, y), D2D1_FIGURE_BEGIN_FILLED); s->fig_open = true;
}
void bd_c2d_line_to(uint64_t hs, float x, float y) {
    auto *s = S(hs); if (!s) return; s->ensure_sink(); if (!s->sink) return;
    if (!s->fig_open) { s->sink->BeginFigure(s->xf(x, y), D2D1_FIGURE_BEGIN_FILLED); s->fig_open = true; }
    else s->sink->AddLine(s->xf(x, y));
}
void bd_c2d_quad_to(uint64_t hs, float cx, float cy, float x, float y) {
    auto *s = S(hs); if (!s) return; s->ensure_sink(); if (!s->sink) return;
    if (!s->fig_open) { s->sink->BeginFigure(s->xf(cx, cy), D2D1_FIGURE_BEGIN_FILLED); s->fig_open = true; }
    s->sink->AddQuadraticBezier(D2D1::QuadraticBezierSegment(s->xf(cx, cy), s->xf(x, y)));
}
void bd_c2d_bezier_to(uint64_t hs, float c1x, float c1y, float c2x, float c2y, float x, float y) {
    auto *s = S(hs); if (!s) return; s->ensure_sink(); if (!s->sink) return;
    if (!s->fig_open) { s->sink->BeginFigure(s->xf(c1x, c1y), D2D1_FIGURE_BEGIN_FILLED); s->fig_open = true; }
    s->sink->AddBezier(D2D1::BezierSegment(s->xf(c1x, c1y), s->xf(c2x, c2y), s->xf(x, y)));
}
void bd_c2d_ellipse(uint64_t hs, float x, float y, float rx, float ry, float rot, float start, float end, uint32_t ccw) {
    auto *s = S(hs); if (!s || rx < 0 || ry < 0) return;
    double sweep = ccw ? (start - end) : (end - start);
    if (sweep < 0) sweep += std::ceil(-sweep / (2.0 * kPi)) * 2.0 * kPi;
    if (sweep > 2.0 * kPi) sweep = 2.0 * kPi;
    int segs = std::max(1, static_cast<int>(std::ceil(sweep / (kPi * 0.25))));
    double dt = (ccw ? -sweep : sweep) / segs;
    double cr = std::cos(rot), sr = std::sin(rot);
    auto pt = [&](double t) {
        double lx = rx * std::cos(t), ly = ry * std::sin(t);
        return std::pair<float, float>(static_cast<float>(x + lx * cr - ly * sr), static_cast<float>(y + lx * sr + ly * cr));
    };
    auto [sx, sy] = pt(start);
    bd_c2d_line_to(hs, sx, sy);
    double k = (4.0 / 3.0) * std::tan(dt * 0.25);
    for (int i = 0; i < segs; i++) {
        double t0 = start + i * dt, t1 = t0 + dt;
        double x0 = rx * std::cos(t0), y0 = ry * std::sin(t0);
        double x1 = rx * std::cos(t1), y1 = ry * std::sin(t1);
        double c1x = x0 - k * rx * std::sin(t0), c1y = y0 + k * ry * std::cos(t0);
        double c2x = x1 + k * rx * std::sin(t1), c2y = y1 - k * ry * std::cos(t1);
        bd_c2d_bezier_to(hs,
            static_cast<float>(x + c1x * cr - c1y * sr), static_cast<float>(y + c1x * sr + c1y * cr),
            static_cast<float>(x + c2x * cr - c2y * sr), static_cast<float>(y + c2x * sr + c2y * cr),
            static_cast<float>(x + x1 * cr - y1 * sr), static_cast<float>(y + x1 * sr + y1 * cr));
    }
}
void bd_c2d_arc(uint64_t hs, float x, float y, float r, float start, float end, uint32_t ccw) {
    bd_c2d_ellipse(hs, x, y, r, r, 0.0f, start, end, ccw);
}
void bd_c2d_rect(uint64_t hs, float x, float y, float w, float h) {
    auto *s = S(hs); if (!s) return;
    bool simple = !s->geom && !s->st().ctm._12 && !s->st().ctm._21;
    bd_c2d_move_to(hs, x, y); bd_c2d_line_to(hs, x + w, y);
    bd_c2d_line_to(hs, x + w, y + h); bd_c2d_line_to(hs, x, y + h);
    bd_c2d_close_path(hs);
    s->rect_path = simple;
}
void bd_c2d_round_rect(uint64_t hs, float x, float y, float w, float h, float tl, float tr, float br, float bl) {
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    if (w <= 0 || h <= 0) return;
    float r0 = std::max(0.0f, tl), r1 = std::max(0.0f, tr), r2 = std::max(0.0f, br), r3 = std::max(0.0f, bl);
    float sc = 1.0f;
    if (r0 + r1 > w) sc = std::min(sc, w / (r0 + r1));
    if (r2 + r3 > w) sc = std::min(sc, w / (r2 + r3));
    if (r0 + r3 > h) sc = std::min(sc, h / (r0 + r3));
    if (r1 + r2 > h) sc = std::min(sc, h / (r1 + r2));
    r0 *= sc; r1 *= sc; r2 *= sc; r3 *= sc;
    bd_c2d_move_to(hs, x + r0, y);
    bd_c2d_arc(hs, x + w - r1, y + r1, r1, static_cast<float>(-kPi * 0.5), 0.0f, 0);
    bd_c2d_arc(hs, x + w - r2, y + h - r2, r2, 0.0f, static_cast<float>(kPi * 0.5), 0);
    bd_c2d_arc(hs, x + r3, y + h - r3, r3, static_cast<float>(kPi * 0.5), static_cast<float>(kPi), 0);
    bd_c2d_arc(hs, x + r0, y + r0, r0, static_cast<float>(kPi), static_cast<float>(1.5 * kPi), 0);
    bd_c2d_close_path(hs);
}
void bd_c2d_fill(uint64_t hs, uint32_t evenodd) {
    auto *s = S(hs); if (!s || !s->rt) return;
    auto shape = s->fill_geometry(evenodd != 0); if (!shape) return;
    s->paint([&] {
        s->rt->SetTransform(D2D1::Matrix3x2F::Identity());
        if (auto b = s->make_fill_brush()) s->rt->FillGeometry(shape.Get(), b.Get());
    });
}
void bd_c2d_stroke(uint64_t hs) {
    auto *s = S(hs); if (!s || !s->rt) return;
    s->close_sink(); if (!s->geom) return;
    s->paint([&] {
        s->rt->SetTransform(D2D1::Matrix3x2F::Identity());
        float sx = std::hypot(s->st().ctm._11, s->st().ctm._12);
        auto b = s->make_stroke_brush(); auto ss = s->make_stroke_style();
        if (b) s->rt->DrawGeometry(s->geom.Get(), b.Get(), s->st().line_width * std::max(0.01f, sx), ss.Get());
    });
}
void bd_c2d_clip(uint64_t hs, uint32_t evenodd) {
    auto *s = S(hs); if (!s || !s->rt) return;
    auto shape = s->fill_geometry(evenodd != 0); if (!shape) return;
    s->begin_draw();
    s->rt->SetTransform(D2D1::Matrix3x2F::Identity());
    BdC2d::Clip clip{shape};
    if (s->rect_path && SUCCEEDED(shape->GetBounds(nullptr, &clip.rect))) {
        const auto &r = clip.rect;
        if (r.left == std::floor(r.left) && r.top == std::floor(r.top) &&
            r.right == std::floor(r.right) && r.bottom == std::floor(r.bottom)) clip.mask.Reset();
    }
    clip.push(s->rt.Get());
    s->clips.push_back(std::move(clip));
}
void bd_c2d_set_fill_rgba(uint64_t hs, float r, float g, float b, float a) { if (auto *s = S(hs)) { s->st().grad.Reset(); s->st().fill = D2D1::ColorF(r, g, b, a); } }
void bd_c2d_set_stroke_rgba(uint64_t hs, float r, float g, float b, float a) { if (auto *s = S(hs)) s->st().stroke = D2D1::ColorF(r, g, b, a); }
void bd_c2d_set_fill_linear_grad(uint64_t hs, float x0, float y0, float x1, float y1, const float *stops, size_t len, uint32_t count) {
    auto *s = S(hs); if (!s || !s->rt || !stops || count == 0 || len < size_t(count) * 5) return;
    std::vector<D2D1_GRADIENT_STOP> gs(count);
    for (uint32_t i = 0; i < count; i++) gs[i] = { stops[i*5], D2D1::ColorF(stops[i*5+1], stops[i*5+2], stops[i*5+3], stops[i*5+4]) };
    ComPtr<ID2D1GradientStopCollection> col;
    if (FAILED(s->rt->CreateGradientStopCollection(gs.data(), count, &col))) return;
    ComPtr<ID2D1LinearGradientBrush> br;
    if (SUCCEEDED(s->rt->CreateLinearGradientBrush(D2D1::LinearGradientBrushProperties(D2D1::Point2F(x0, y0), D2D1::Point2F(x1, y1)), col.Get(), &br))) s->st().grad = br;
}
void bd_c2d_set_fill_radial_grad(uint64_t hs, float x0, float y0, float r0, float x1, float y1, float r1, const float *stops, size_t len, uint32_t count) {
    (void)r0;
    auto *s = S(hs); if (!s || !s->rt || !stops || count == 0 || len < size_t(count) * 5) return;
    std::vector<D2D1_GRADIENT_STOP> gs(count);
    for (uint32_t i = 0; i < count; i++) gs[i] = { stops[i*5], D2D1::ColorF(stops[i*5+1], stops[i*5+2], stops[i*5+3], stops[i*5+4]) };
    ComPtr<ID2D1GradientStopCollection> col;
    if (FAILED(s->rt->CreateGradientStopCollection(gs.data(), count, &col))) return;
    ComPtr<ID2D1RadialGradientBrush> br;
    float rr = std::max(0.001f, r1);
    if (SUCCEEDED(s->rt->CreateRadialGradientBrush(D2D1::RadialGradientBrushProperties(D2D1::Point2F(x1, y1), D2D1::Point2F(x0 - x1, y0 - y1), rr, rr), col.Get(), &br))) s->st().grad = br;
}
void bd_c2d_set_line_width(uint64_t hs, float w) { if (auto *s = S(hs)) if (std::isfinite(w) && w > 0) s->st().line_width = w; }
void bd_c2d_set_line_cap(uint64_t hs, uint32_t c) { if (auto *s = S(hs)) s->st().cap = c == 1 ? D2D1_CAP_STYLE_ROUND : (c == 2 ? D2D1_CAP_STYLE_SQUARE : D2D1_CAP_STYLE_FLAT); }
void bd_c2d_set_line_join(uint64_t hs, uint32_t j) { if (auto *s = S(hs)) s->st().join = j == 1 ? D2D1_LINE_JOIN_ROUND : (j == 2 ? D2D1_LINE_JOIN_BEVEL : D2D1_LINE_JOIN_MITER); }
void bd_c2d_set_line_dash(uint64_t hs, float a, float b) { if (auto *s = S(hs)) { s->st().has_dash = (a > 0 || b > 0); s->st().dash[0] = std::max(0.0f, a); s->st().dash[1] = std::max(0.0f, b); } }
void bd_c2d_set_line_dash_offset(uint64_t hs, float off) { if (auto *s = S(hs)) if (std::isfinite(off)) s->st().dash_offset = off; }
void bd_c2d_set_global_alpha(uint64_t hs, float a) { if (auto *s = S(hs)) if (std::isfinite(a)) s->st().alpha = std::clamp(a, 0.0f, 1.0f); }
void bd_c2d_set_composite(uint64_t hs, uint32_t op) {
    if (auto *s = S(hs); s && op <= BD_C2D_COMP_DIFFERENCE) s->st().composite = op;
}
void bd_c2d_set_shadow(uint64_t hs, float blur, float ox, float oy, float r, float g, float b, float a) { (void)hs; (void)blur; (void)ox; (void)oy; (void)r; (void)g; (void)b; (void)a; }

void bd_c2d_put_rgba(uint64_t hs, uint32_t x, uint32_t y, uint32_t w, uint32_t h, const uint8_t *rgba, size_t len) {
    auto *s = S(hs); if (!s || !s->bmp || !rgba || x >= s->w || y >= s->h) return;
    s->end_draw();
    s->unlock_read();
    s->freshly_cleared = false;
    uint32_t cw = std::min(w, s->w - x), ch = std::min(h, s->h - y);
    WICRect rc = { static_cast<INT>(x), static_cast<INT>(y), static_cast<INT>(cw), static_cast<INT>(ch) };
    ComPtr<IWICBitmapLock> lock;
    if (FAILED(s->bmp->Lock(&rc, WICBitmapLockWrite, &lock))) return;
    UINT stride = 0, sz = 0; BYTE *ptr = nullptr;
    if (SUCCEEDED(lock->GetStride(&stride)) && SUCCEEDED(lock->GetDataPointer(&sz, &ptr))) {
        for (uint32_t row = 0; row < ch; row++) {
            uint8_t *dr = ptr + size_t(row) * stride;
            for (uint32_t col = 0; col < cw; col++) {
                size_t si = (size_t(row) * w + col) * 4;
                if (si + 3 >= len) break;
                uint32_t r = rgba[si], g = rgba[si+1], b = rgba[si+2], a = rgba[si+3];
                dr[col*4+0] = uint8_t((b * a + 127) / 255);
                dr[col*4+1] = uint8_t((g * a + 127) / 255);
                dr[col*4+2] = uint8_t((r * a + 127) / 255);
                dr[col*4+3] = uint8_t(a);
            }
        }
    }
    s->dirty = true;
}
void bd_c2d_draw_surface(uint64_t hdst, uint64_t hsrc, float dx, float dy, float dw, float dh) {
    auto *dst = S(hdst), *src = S(hsrc); if (!dst || !src || !dst->rt || !src->bmp) return;
    src->end_draw();
    src->unlock_read();
    ComPtr<ID2D1Bitmap> b;
    if (FAILED(dst->rt->CreateBitmapFromWicBitmap(src->bmp.Get(), &b))) return;
    dst->paint([&] {
        dst->rt->SetTransform(dst->st().ctm);
        dst->rt->DrawBitmap(b.Get(), D2D1::RectF(dx, dy, dx + dw, dy + dh), dst->st().alpha);
    });
}
void bd_c2d_set_font(uint64_t hs, const uint8_t *families, size_t fam_len, float size_px, uint32_t weight, uint32_t flags, const uint8_t *features, size_t feat_len, const uint8_t *axes, size_t axes_len) {
    auto *s = S(hs); if (!s) return;
    s->st().families.assign(families ? reinterpret_cast<const char *>(families) : "", fam_len);
    s->st().font_size = size_px; s->st().font_weight = weight; s->st().font_flags = flags;
    if (features && feat_len > 0) s->st().features.assign(reinterpret_cast<const char *>(features), feat_len);
    s->st().axes.assign(axes ? reinterpret_cast<const char *>(axes) : "", axes ? axes_len : 0);
}
void bd_c2d_set_font_features(uint64_t hs, const uint8_t *features, size_t feat_len) {
    auto *s = S(hs); if (!s) return;
    s->st().features.assign(features ? reinterpret_cast<const char *>(features) : "", feat_len);
}
void bd_c2d_set_text_align(uint64_t hs, uint32_t a) { if (auto *s = S(hs)) s->st().align = a; }
void bd_c2d_set_text_baseline(uint64_t hs, uint32_t b) { if (auto *s = S(hs)) s->st().baseline = b; }
void bd_c2d_set_letter_spacing(uint64_t hs, float px) { if (auto *s = S(hs)) if (std::isfinite(px)) s->st().letter_spacing = px; }

void bd_c2d_draw_text(uint64_t hs, const uint8_t *text, size_t len, float x, float y, uint32_t is_stroke) {
    auto *s = S(hs); if (!s || !s->rt || !text || len == 0) return;
    auto fmt = make_text_format(s->st().families, s->st().font_size, s->st().font_weight, s->st().font_flags, s->st().axes);
    if (!fmt) return;
    auto ws = utf8_to_wide(text, len);
    auto lay = make_layout(fmt.Get(), ws, s->st().letter_spacing, s->st().features);
    if (!lay) return;
    DWRITE_TEXT_METRICS tm{}; lay->GetMetrics(&tm);
    DWRITE_LINE_METRICS lm{}; UINT32 lc = 0; lay->GetLineMetrics(&lm, 1, &lc);
    float dx = x;
    if (s->st().align == BD_C2D_ALIGN_CENTER) dx -= tm.widthIncludingTrailingWhitespace * 0.5f;
    else if (s->st().align == BD_C2D_ALIGN_RIGHT) dx -= tm.widthIncludingTrailingWhitespace;
    float dy = y - lm.baseline;
    if (s->st().baseline == BD_C2D_BASE_TOP) dy = y;
    else if (s->st().baseline == BD_C2D_BASE_MIDDLE) dy = y - lm.height * 0.5f;
    else if (s->st().baseline == BD_C2D_BASE_BOTTOM) dy = y - lm.height;
    s->paint([&] {
        s->rt->SetTransform(s->st().ctm);
        ComPtr<ID2D1Brush> br = is_stroke ? ComPtr<ID2D1Brush>(s->make_stroke_brush()) : s->make_fill_brush();
        if (br) s->rt->DrawTextLayout(D2D1::Point2F(dx, dy), lay.Get(), br.Get(), D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT);
    });
}

uint32_t bd_c2d_measure_run(const uint8_t *families, size_t fam_len, float size_px, uint32_t weight, uint32_t flags,
                            const uint8_t *features, size_t feat_len, const uint8_t *axes, size_t axes_len,
                            const uint8_t *text, size_t text_len,
                            float letter_spacing, uint8_t *out, size_t out_len) {
    if (!out || out_len < 12) return 0u;
    std::string fam(families ? reinterpret_cast<const char *>(families) : "", fam_len);
    std::string feat(features ? reinterpret_cast<const char *>(features) : "", feat_len);
    auto fmt = make_text_format(fam, size_px, weight, flags,
                                std::string(axes ? reinterpret_cast<const char *>(axes) : "", axes ? axes_len : 0));
    if (!fmt) return 0u;
    std::wstring ws = (text && text_len > 0) ? utf8_to_wide(text, text_len) : L"M";
    auto lay = make_layout(fmt.Get(), ws, std::isfinite(letter_spacing) ? letter_spacing : 0.0f, feat);
    if (!lay) return 0u;
    DWRITE_TEXT_METRICS tm{}; lay->GetMetrics(&tm);
    DWRITE_LINE_METRICS lm{}; UINT32 lc = 0; lay->GetLineMetrics(&lm, 1, &lc);
    float width = (text && text_len > 0) ? tm.widthIncludingTrailingWhitespace : 0.0f;
    float ascent = lm.baseline;
    float descent = std::max(0.0f, lm.height - lm.baseline);
    std::memcpy(out + 0, &width, 4);
    std::memcpy(out + 4, &ascent, 4);
    std::memcpy(out + 8, &descent, 4);
    return 12u;
}

// Adds `ff` to the collection kept for `alias`. Call with g_mu held.
static void add_alias_font(const uint8_t *alias, size_t alias_len, IDWriteFontFile *ff) {
    std::wstring wa = utf8_to_wide(alias, alias_len);
    if (wa.empty()) return;
    auto it = std::find_if(g_alias_fonts.begin(), g_alias_fonts.end(), [&](const AliasFonts &af) {
        return CompareStringOrdinal(af.alias.c_str(), -1, wa.c_str(), -1, TRUE) == CSTR_EQUAL;
    });
    if (it == g_alias_fonts.end()) {
        AliasFonts af;
        af.alias = wa;
        if (FAILED(g_dw5->CreateFontSetBuilder(&af.builder))) return;
        g_alias_fonts.push_back(std::move(af));
        it = g_alias_fonts.end() - 1;
    }
    ComPtr<IDWriteFontSet> fs;
    if (FAILED(it->builder->AddFontFile(ff)) || FAILED(it->builder->CreateFontSet(&fs))) return;
    ComPtr<IDWriteFontCollection> col;
    ComPtr<IDWriteFontCollection2> col2;
    // The typographic model keeps every instance of a variable font in one family.
    if (g_dw6 && SUCCEEDED(g_dw6->CreateFontCollectionFromFontSet(fs.Get(), DWRITE_FONT_FAMILY_MODEL_TYPOGRAPHIC, &col2))) {
        col = col2;
    } else {
        ComPtr<IDWriteFontCollection1> col1;
        if (FAILED(g_dw5->CreateFontCollectionFromFontSet(fs.Get(), &col1))) return;
        col = col1;
    }
    ComPtr<IDWriteFontFamily> fam;
    ComPtr<IDWriteLocalizedStrings> names;
    UINT32 len = 0;
    if (col->GetFontFamilyCount() == 0 || FAILED(col->GetFontFamily(0, &fam)) ||
        FAILED(fam->GetFamilyNames(&names)) || FAILED(names->GetStringLength(0, &len)) || len == 0) return;
    std::wstring ws(len + 1, L'\0');
    if (FAILED(names->GetString(0, ws.data(), len + 1))) return;
    ws.resize(len);
    it->family = ws;
    it->col = col;
}

uint32_t bd_c2d_register_font_bytes(const uint8_t *alias, size_t alias_len, const uint8_t *data, size_t data_len) {
    if (!data || data_len < 4 || !ensure_dwrite()) return 0u;
    std::lock_guard<std::mutex> lk(g_mu);
    if (!g_dw5 || !g_mem_loader || !g_font_set_builder) return 0u;
    uint32_t key = ++g_font_key_seq;
    ComPtr<IDWriteFontFile> ff;
    if (FAILED(g_mem_loader->CreateInMemoryFontFileReference(g_dw5.Get(), data, static_cast<UINT32>(data_len), nullptr, &ff))) return 0u;
    (void)key;
    if (FAILED(g_font_set_builder->AddFontFile(ff.Get()))) return 0u;
    ComPtr<IDWriteFontSet> fs;
    if (FAILED(g_font_set_builder->CreateFontSet(&fs))) return 0u;
    g_custom_fonts.Reset();
    bool ok = SUCCEEDED(g_dw5->CreateFontCollectionFromFontSet(fs.Get(), &g_custom_fonts));
    if (ok) add_alias_font(alias, alias_len, ff.Get());
    g_font_gen.fetch_add(1u, std::memory_order_release);
    return ok ? 1u : 0u;
}

uint32_t bd_c2d_register_font_file(const uint8_t *alias, size_t alias_len, const uint8_t *path, size_t path_len) {
    if (!path || path_len == 0 || !ensure_dwrite()) return 0u;
    std::wstring wp = utf8_to_wide(path, path_len);
    if (wp.empty()) return 0u;
    (void)AddFontResourceExW(wp.c_str(), FR_PRIVATE, nullptr);
    std::lock_guard<std::mutex> lk(g_mu);
    if (!g_dw5 || !g_font_set_builder) return 0u;
    ComPtr<IDWriteFontFile> ff;
    if (FAILED(g_dw5->CreateFontFileReference(wp.c_str(), nullptr, &ff))) return 0u;
    if (FAILED(g_font_set_builder->AddFontFile(ff.Get()))) return 0u;
    ComPtr<IDWriteFontSet> fs;
    if (FAILED(g_font_set_builder->CreateFontSet(&fs))) return 0u;
    g_custom_fonts.Reset();
    bool ok = SUCCEEDED(g_dw5->CreateFontCollectionFromFontSet(fs.Get(), &g_custom_fonts));
    if (ok) add_alias_font(alias, alias_len, ff.Get());
    g_font_gen.fetch_add(1u, std::memory_order_release);
    return ok ? 1u : 0u;
}

uint32_t bd_c2d_list_system_fonts(uint8_t *out, size_t out_len) {
    if (!ensure_factories()) return 0u;
    ComPtr<IDWriteFontCollection> col;
    if (FAILED(g_dw->GetSystemFontCollection(&col, FALSE))) return 0u;
    UINT32 cnt = col->GetFontFamilyCount();
    uint32_t total = 0;
    for (UINT32 i = 0; i < cnt; i++) {
        ComPtr<IDWriteFontFamily> fam;
        ComPtr<IDWriteLocalizedStrings> names;
        if (FAILED(col->GetFontFamily(i, &fam)) || FAILED(fam->GetFamilyNames(&names))) continue;
        UINT32 idx = 0; BOOL exists = FALSE;
        (void)names->FindLocaleName(L"en-us", &idx, &exists);
        if (!exists) idx = 0;
        UINT32 len = 0;
        if (FAILED(names->GetStringLength(idx, &len)) || len == 0) continue;
        std::wstring ws(len + 1, L'\0');
        if (FAILED(names->GetString(idx, ws.data(), len + 1))) continue;
        ws.resize(len);
        std::string u = wide_to_utf8(ws);
        if (out && size_t(total) + u.size() + 1 <= out_len) {
            std::memcpy(out + total, u.data(), u.size());
            out[total + u.size()] = '\n';
        }
        total += static_cast<uint32_t>(u.size() + 1);
    }
    return total;
}

} // extern "C"
