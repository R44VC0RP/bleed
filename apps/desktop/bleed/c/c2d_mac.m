// macOS CoreGraphics + CoreText implementation of c2d_abi.h.
// Compiled with -fobjc-arc. Keeps CGContext CTM at the top-left device-pixel
// base transform and stores the current path in device-pixel space so
// fill/stroke/clip preserve the path and setTransform never drifts or fails on
// singular matrices.
#if !__has_feature(objc_arc)
#error "c2d_mac.m requires -fobjc-arc"
#endif

#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreText/CoreText.h>
#include <math.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

#include "c2d_abi.h"

#define H(p) ((uint64_t)(uintptr_t)(p))
#define P(T, h) ((T)(uintptr_t)(h))
#define BD_C2D_MAX_STACK 64
#define BD_C2D_MAX_REG_FONTS 64
#define BD_C2D_FONT_CACHE 128
#define BD_C2D_TAG_WGHT 0x77676874u
#define BD_C2D_TAG_OPSZ 0x6f70737au
#define BD_C2D_TWO_PI 6.28318530717958647692

// ---- Global font registry & cache ------------------------------------------

typedef struct RegFont {
    char                alias_lc[128];
    char                family_lc[128];
    CTFontDescriptorRef desc;
    int                 italic;
    int                 has_wght;
    double              wght_min, wght_max;
    int                 has_opsz;
    double              opsz_min, opsz_max;
} RegFont;

typedef struct FontCacheEntry {
    uint64_t  hash;
    char      key[320];
    char      axes[BD_C2D_AXES_CAP];
    size_t    axes_len;
    CTFontRef font;
} FontCacheEntry;

static pthread_mutex_t g_font_mu = PTHREAD_MUTEX_INITIALIZER;
static RegFont         g_reg_fonts[BD_C2D_MAX_REG_FONTS];
static size_t          g_reg_count = 0;
static uint64_t        g_reg_gen = 1;
static FontCacheEntry  g_font_cache[BD_C2D_FONT_CACHE];
static uint64_t        g_font_cache_gen = 0;
static CGColorSpaceRef g_srgb = NULL;

static CGColorSpaceRef get_srgb(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        g_srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        if (!g_srgb) g_srgb = CGColorSpaceCreateDeviceRGB();
    });
    return g_srgb;
}

static void to_lower_ascii(const char *src, size_t n, char *dst, size_t cap) {
    if (cap == 0) return;
    size_t m = n < cap - 1 ? n : cap - 1;
    for (size_t i = 0; i < m; i++) {
        unsigned char c = (unsigned char)src[i];
        dst[i] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : (char)c;
    }
    dst[m] = '\0';
}

static uint64_t fnv1a(const void *data, size_t n) {
    const uint8_t *p = (const uint8_t *)data;
    uint64_t h = 14695981039346656037uLL;
    for (size_t i = 0; i < n; i++) {
        h ^= p[i];
        h *= 1099511628211uLL;
    }
    return h ? h : 1uLL;
}

static CGFloat css_weight_to_ct(uint32_t w) {
    if (w <= 100) return -0.80;
    if (w <= 200) return -0.60;
    if (w <= 300) return -0.40;
    if (w <= 400) return  0.00;
    if (w <= 450) return  0.115;
    if (w <= 500) return  0.23;
    if (w <= 550) return  0.265;
    if (w <= 600) return  0.30;
    if (w <= 700) return  0.40;
    if (w <= 800) return  0.56;
    return 0.62;
}

static void inspect_axes(CTFontDescriptorRef desc, RegFont *rf) {
    CTFontRef probe = CTFontCreateWithFontDescriptor(desc, 16.0, NULL);
    if (!probe) return;
    CTFontSymbolicTraits tr = CTFontGetSymbolicTraits(probe);
    rf->italic = (tr & kCTFontTraitItalic) != 0;
    CFStringRef fam = CTFontCopyFamilyName(probe);
    if (fam) {
        char tmp[128] = { 0 };
        if (CFStringGetCString(fam, tmp, sizeof(tmp), kCFStringEncodingUTF8)) {
            to_lower_ascii(tmp, strlen(tmp), rf->family_lc, sizeof(rf->family_lc));
        }
        CFRelease(fam);
    }
    CFArrayRef axes = CTFontCopyVariationAxes(probe);
    if (axes) {
        CFIndex cnt = CFArrayGetCount(axes);
        for (CFIndex i = 0; i < cnt; i++) {
            CFDictionaryRef ax = (CFDictionaryRef)CFArrayGetValueAtIndex(axes, i);
            if (!ax) continue;
            CFNumberRef idn = (CFNumberRef)CFDictionaryGetValue(ax, kCTFontVariationAxisIdentifierKey);
            CFNumberRef mnn = (CFNumberRef)CFDictionaryGetValue(ax, kCTFontVariationAxisMinimumValueKey);
            CFNumberRef mxn = (CFNumberRef)CFDictionaryGetValue(ax, kCTFontVariationAxisMaximumValueKey);
            int32_t tag = 0;
            double mn = 0.0, mx = 0.0;
            if (!idn || !CFNumberGetValue(idn, kCFNumberSInt32Type, &tag)) continue;
            if (mnn) CFNumberGetValue(mnn, kCFNumberDoubleType, &mn);
            if (mxn) CFNumberGetValue(mxn, kCFNumberDoubleType, &mx);
            if ((uint32_t)tag == BD_C2D_TAG_WGHT) {
                rf->has_wght = 1; rf->wght_min = mn; rf->wght_max = mx;
            } else if ((uint32_t)tag == BD_C2D_TAG_OPSZ) {
                rf->has_opsz = 1; rf->opsz_min = mn; rf->opsz_max = mx;
            }
        }
        CFRelease(axes);
    }
    CFRelease(probe);
}

static NSArray *build_ot_features(const uint8_t *feat, size_t feat_len, int small_caps) {
    if ((!feat || feat_len == 0) && !small_caps) return nil;
    NSMutableArray *arr = [NSMutableArray array];
    if (small_caps) {
        [arr addObject:@{
            (__bridge id)kCTFontOpenTypeFeatureTag: @"smcp",
            (__bridge id)kCTFontOpenTypeFeatureValue: @1,
        }];
    }
    size_t i = 0;
    while (feat && i < feat_len) {
        size_t start = i;
        while (i < feat_len && feat[i] != ',') i++;
        size_t len = i - start;
        if (i < feat_len && feat[i] == ',') i++;
        if (len >= 4) {
            char tag[5] = { (char)feat[start], (char)feat[start + 1], (char)feat[start + 2], (char)feat[start + 3], '\0' };
            int val = 1;
            if (len >= 6 && feat[start + 4] == '=') {
                val = 0;
                for (size_t k = start + 5; k < start + len; k++) {
                    if (feat[k] >= '0' && feat[k] <= '9') val = val * 10 + (feat[k] - '0');
                }
            }
            NSString *ts = [NSString stringWithUTF8String:tag];
            if (ts && ts.length == 4) {
                [arr addObject:@{
                    (__bridge id)kCTFontOpenTypeFeatureTag: ts,
                    (__bridge id)kCTFontOpenTypeFeatureValue: @(val),
                }];
            }
        }
    }
    return arr.count > 0 ? arr : nil;
}

static CTFontRef make_from_reg(const RegFont *rf, CGFloat size_px, uint32_t weight, NSArray *ot) {
    NSMutableDictionary *attrs = [NSMutableDictionary dictionary];
    if (rf->has_wght || rf->has_opsz) {
        NSMutableDictionary *vars = [NSMutableDictionary dictionary];
        if (rf->has_wght) {
            double w = (double)weight;
            if (w < rf->wght_min) w = rf->wght_min;
            if (w > rf->wght_max) w = rf->wght_max;
            vars[@((int32_t)BD_C2D_TAG_WGHT)] = @(w);
        }
        if (rf->has_opsz) {
            double o = (double)size_px;
            if (o < rf->opsz_min) o = rf->opsz_min;
            if (o > rf->opsz_max) o = rf->opsz_max;
            vars[@((int32_t)BD_C2D_TAG_OPSZ)] = @(o);
        }
        attrs[(__bridge id)kCTFontVariationAttribute] = vars;
    } else {
        attrs[(__bridge id)kCTFontTraitsAttribute] = @{
            (__bridge id)kCTFontWeightTrait: @(css_weight_to_ct(weight)),
        };
    }
    if (ot) attrs[(__bridge id)kCTFontFeatureSettingsAttribute] = ot;
    CTFontDescriptorRef mod = CTFontDescriptorCreateCopyWithAttributes(rf->desc, (__bridge CFDictionaryRef)attrs);
    if (!mod) return CTFontCreateWithFontDescriptor(rf->desc, size_px, NULL);
    CTFontRef f = CTFontCreateWithFontDescriptor(mod, size_px, NULL);
    CFRelease(mod);
    return f;
}

static CTFontRef try_system_family(const char *fam, size_t len, CGFloat size_px,
                                   uint32_t weight, int italic, NSArray *ot) {
    char lc[128];
    to_lower_ascii(fam, len, lc, sizeof(lc));
    if (lc[0] == '\0') return NULL;

    // Generic CSS families.
    if (strcmp(lc, "sans-serif") == 0 || strcmp(lc, "ui-sans-serif") == 0 ||
        strcmp(lc, "system-ui") == 0 || strcmp(lc, "-apple-system") == 0 ||
        strcmp(lc, "inter fallback") == 0) {
        CTFontRef base = CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, size_px, NULL);
        if (!base) return NULL;
        NSMutableDictionary *traits = [NSMutableDictionary dictionary];
        traits[(__bridge id)kCTFontWeightTrait] = @(css_weight_to_ct(weight));
        if (italic) traits[(__bridge id)kCTFontSymbolicTrait] = @(kCTFontTraitItalic);
        NSMutableDictionary *attrs = [NSMutableDictionary dictionary];
        attrs[(__bridge id)kCTFontTraitsAttribute] = traits;
        if (ot) attrs[(__bridge id)kCTFontFeatureSettingsAttribute] = ot;
        CTFontDescriptorRef d = CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)attrs);
        CTFontRef f = d ? CTFontCreateCopyWithAttributes(base, size_px, NULL, d) : NULL;
        if (d) CFRelease(d);
        if (f) { CFRelease(base); return f; }
        return base;
    }
    if (strcmp(lc, "monospace") == 0 || strcmp(lc, "ui-monospace") == 0) {
        fam = "Menlo";
        len = 5;
        // Prefer SF Mono if installed.
        CTFontRef sfm = try_system_family("SF Mono", 7, size_px, weight, italic, ot);
        if (sfm) return sfm;
    } else if (strcmp(lc, "serif") == 0 || strcmp(lc, "ui-serif") == 0) {
        fam = "Georgia";
        len = 7;
    }

    NSString *name = [[NSString alloc] initWithBytes:fam length:len encoding:NSUTF8StringEncoding];
    if (!name || name.length == 0) return NULL;
    NSMutableDictionary *traits = [NSMutableDictionary dictionary];
    traits[(__bridge id)kCTFontWeightTrait] = @(css_weight_to_ct(weight));
    if (italic) traits[(__bridge id)kCTFontSymbolicTrait] = @(kCTFontTraitItalic);
    NSMutableDictionary *attrs = [NSMutableDictionary dictionary];
    attrs[(__bridge id)kCTFontFamilyNameAttribute] = name;
    attrs[(__bridge id)kCTFontTraitsAttribute] = traits;
    if (ot) attrs[(__bridge id)kCTFontFeatureSettingsAttribute] = ot;
    CTFontDescriptorRef query = CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)attrs);
    if (!query) return NULL;
    NSSet *mandatory = [NSSet setWithObject:(__bridge id)kCTFontFamilyNameAttribute];
    CTFontDescriptorRef matched = CTFontDescriptorCreateMatchingFontDescriptor(query, (__bridge CFSetRef)mandatory);
    CFRelease(query);
    if (!matched) return NULL;
    CTFontRef f = CTFontCreateWithFontDescriptor(matched, size_px, NULL);
    CFRelease(matched);
    return f;
}

// Applies explicit axis values over the ones `font` was resolved with. Takes
// ownership of `font` and returns a retained font.
static CTFontRef apply_var_axes(CTFontRef font, CGFloat size_px, const uint8_t *axes, size_t axes_len) {
    if (!font || !axes || axes_len == 0) return font;
    NSArray *have = CFBridgingRelease(CTFontCopyVariationAxes(font));
    if (have.count == 0) return font;
    NSDictionary *cur = CFBridgingRelease(CTFontCopyVariation(font));
    NSMutableDictionary *vars = cur ? [cur mutableCopy] : [NSMutableDictionary dictionary];
    BOOL changed = NO;
    size_t pos = 0;
    uint32_t tag = 0;
    double val = 0.0;
    for (int n = 0; n < BD_C2D_MAX_AXES && bd_c2d_next_axis(axes, axes_len, &pos, &tag, &val); n++) {
        for (NSDictionary *ax in have) {
            NSNumber *idn = ax[(__bridge id)kCTFontVariationAxisIdentifierKey];
            if (!idn || (uint32_t)idn.intValue != tag) continue;
            NSNumber *mnn = ax[(__bridge id)kCTFontVariationAxisMinimumValueKey];
            NSNumber *mxn = ax[(__bridge id)kCTFontVariationAxisMaximumValueKey];
            if (mnn && val < mnn.doubleValue) val = mnn.doubleValue;
            if (mxn && val > mxn.doubleValue) val = mxn.doubleValue;
            vars[idn] = @(val);
            changed = YES;
            break;
        }
    }
    if (!changed) return font;
    NSDictionary *attrs = @{ (__bridge id)kCTFontVariationAttribute: vars };
    CTFontDescriptorRef d = CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)attrs);
    if (!d) return font;
    CTFontRef f = CTFontCreateCopyWithAttributes(font, size_px, NULL, d);
    CFRelease(d);
    if (!f) return font;
    CFRelease(font);
    return f;
}

// Returns a retained CTFontRef.
static CTFontRef resolve_font(const uint8_t *families, size_t fam_len,
                              float size_px, uint32_t weight, uint32_t flags,
                              const uint8_t *features, size_t feat_len,
                              const uint8_t *axes, size_t axes_len) {
    CGFloat sz = (isfinite(size_px) && size_px > 0.25f) ? (CGFloat)size_px : 12.0;
    if (weight < 100) weight = 400;
    if (weight > 900) weight = 900;
    int italic = (flags & BD_C2D_FONT_ITALIC) != 0;
    int small_caps = (flags & BD_C2D_FONT_SMALL_CAPS) != 0;

    char key[320];
    int kn = snprintf(key, sizeof(key), "%.3f|%u|%u|%.*s|%.*s",
                      (double)sz, weight, flags,
                      (int)(fam_len > 180 ? 180 : fam_len), families ? (const char *)families : "",
                      (int)(feat_len > 80 ? 80 : feat_len), features ? (const char *)features : "");
    size_t klen = kn > 0 ? ((size_t)kn < sizeof(key) - 1 ? (size_t)kn : sizeof(key) - 1) : 0;
    if (!axes) axes_len = 0;
    if (axes_len > BD_C2D_AXES_CAP - 1) axes_len = BD_C2D_AXES_CAP - 1;
    uint64_t h = fnv1a(key, klen);
    if (axes_len > 0) h = (h ^ fnv1a(axes, axes_len)) | 1uLL;
    size_t slot = (size_t)(h % BD_C2D_FONT_CACHE);

    pthread_mutex_lock(&g_font_mu);
    if (g_font_cache_gen != g_reg_gen) {
        for (size_t i = 0; i < BD_C2D_FONT_CACHE; i++) {
            if (g_font_cache[i].font) { CFRelease(g_font_cache[i].font); g_font_cache[i].font = NULL; }
            g_font_cache[i].hash = 0;
        }
        g_font_cache_gen = g_reg_gen;
    }
    if (g_font_cache[slot].font && g_font_cache[slot].hash == h &&
        strcmp(g_font_cache[slot].key, key) == 0 && g_font_cache[slot].axes_len == axes_len &&
        (axes_len == 0 || memcmp(g_font_cache[slot].axes, axes, axes_len) == 0)) {
        CTFontRef hit = (CTFontRef)CFRetain(g_font_cache[slot].font);
        pthread_mutex_unlock(&g_font_mu);
        return hit;
    }

    CTFontRef found = NULL;
    @autoreleasepool {
        NSArray *ot = build_ot_features(features, feat_len, small_caps);
        size_t i = 0;
        while (!found && families && i < fam_len) {
            size_t start = i;
            while (i < fam_len && families[i] != '\n') i++;
            size_t len = i - start;
            if (i < fam_len && families[i] == '\n') i++;
            if (len == 0) continue;
            char lc[128];
            to_lower_ascii((const char *)families + start, len, lc, sizeof(lc));
            // Check process-registered fonts first (exact italic match, then any).
            const RegFont *best = NULL;
            const RegFont *fallback_style = NULL;
            for (size_t r = 0; r < g_reg_count; r++) {
                const RegFont *rf = &g_reg_fonts[r];
                int match = (strcmp(rf->alias_lc, lc) == 0) || (strcmp(rf->family_lc, lc) == 0);
                if (!match && strcmp(lc, "inter") == 0 &&
                    (strcmp(rf->alias_lc, "inter variable") == 0 || strcmp(rf->family_lc, "inter variable") == 0)) {
                    match = 1;
                }
                if (!match) continue;
                if (rf->italic == italic) { best = rf; break; }
                if (!fallback_style) fallback_style = rf;
            }
            if (best) {
                found = make_from_reg(best, sz, weight, ot);
            } else if (fallback_style) {
                found = make_from_reg(fallback_style, sz, weight, ot);
            } else {
                found = try_system_family((const char *)families + start, len, sz, weight, italic, ot);
            }
        }
        if (!found) {
            found = try_system_family("sans-serif", 10, sz, weight, italic, ot);
        }
        if (!found) {
            found = CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, sz, NULL);
        }
        found = apply_var_axes(found, sz, axes, axes_len);
    }

    if (found) {
        if (g_font_cache[slot].font) CFRelease(g_font_cache[slot].font);
        g_font_cache[slot].hash = h;
        memcpy(g_font_cache[slot].key, key, klen + 1);
        if (axes_len > 0) memcpy(g_font_cache[slot].axes, axes, axes_len);
        g_font_cache[slot].axes_len = axes_len;
        g_font_cache[slot].font = (CTFontRef)CFRetain(found);
    }
    pthread_mutex_unlock(&g_font_mu);
    return found;
}

uint32_t bd_c2d_register_font_bytes(const uint8_t *alias, size_t alias_len,
                                    const uint8_t *data, size_t data_len) {
    if (!data || data_len < 4) return 0u;
    uint32_t ok = 0u;
    @autoreleasepool {
        CFDataRef cfd = CFDataCreate(NULL, data, (CFIndex)data_len);
        if (!cfd) return 0u;
        CFArrayRef descs = CTFontManagerCreateFontDescriptorsFromData(cfd);
        CFRelease(cfd);
        if (!descs || CFArrayGetCount(descs) == 0) {
            if (descs) CFRelease(descs);
            return 0u;
        }
        // Register for the current process so CoreText cascade/family lookup also sees it.
        CTFontManagerRegisterFontDescriptors(descs, kCTFontManagerScopeProcess, true, ^bool(CFArrayRef errors, bool done) {
            (void)errors; (void)done;
            return true;
        });
        pthread_mutex_lock(&g_font_mu);
        CFIndex cnt = CFArrayGetCount(descs);
        for (CFIndex i = 0; i < cnt && g_reg_count < BD_C2D_MAX_REG_FONTS; i++) {
            CTFontDescriptorRef d = (CTFontDescriptorRef)CFArrayGetValueAtIndex(descs, i);
            if (!d) continue;
            RegFont cand;
            memset(&cand, 0, sizeof(cand));
            if (alias && alias_len > 0) {
                to_lower_ascii((const char *)alias, alias_len, cand.alias_lc, sizeof(cand.alias_lc));
            }
            inspect_axes(d, &cand);
            // Variable fonts emit one descriptor per named instance; keep one per (alias, family, italic).
            int dup = 0;
            if (cand.has_wght) {
                for (size_t r = 0; r < g_reg_count; r++) {
                    if (g_reg_fonts[r].has_wght && g_reg_fonts[r].italic == cand.italic &&
                        strcmp(g_reg_fonts[r].alias_lc, cand.alias_lc) == 0 &&
                        strcmp(g_reg_fonts[r].family_lc, cand.family_lc) == 0) {
                        dup = 1;
                        break;
                    }
                }
            }
            if (!dup) {
                cand.desc = (CTFontDescriptorRef)CFRetain(d);
                g_reg_fonts[g_reg_count++] = cand;
            }
            ok = 1u;
        }
        if (ok) g_reg_gen++;
        pthread_mutex_unlock(&g_font_mu);
        CFRelease(descs);
    }
    return ok;
}

uint32_t bd_c2d_register_font_file(const uint8_t *alias, size_t alias_len,
                                   const uint8_t *path, size_t path_len) {
    if (!path || path_len == 0) return 0u;
    uint32_t ok = 0u;
    @autoreleasepool {
        CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, path, (CFIndex)path_len, false);
        if (!url) return 0u;
        CFErrorRef err = NULL;
        // Synchronous process-scoped registration exposes all named variable-font
        // weight instances to CTFontDescriptorCreateMatchingFontDescriptor (pkg/ui).
        bool reg = CTFontManagerRegisterFontsForURL(url, kCTFontManagerScopeProcess, &err);
        if (err) {
            if (CFErrorGetCode(err) == kCTFontManagerErrorAlreadyRegistered) reg = true;
            CFRelease(err);
        }
        CFArrayRef descs = CTFontManagerCreateFontDescriptorsFromURL(url);
        CFRelease(url);
        if (descs) {
            pthread_mutex_lock(&g_font_mu);
            CFIndex cnt = CFArrayGetCount(descs);
            for (CFIndex i = 0; i < cnt && g_reg_count < BD_C2D_MAX_REG_FONTS; i++) {
                CTFontDescriptorRef d = (CTFontDescriptorRef)CFArrayGetValueAtIndex(descs, i);
                if (!d) continue;
                RegFont cand;
                memset(&cand, 0, sizeof(cand));
                if (alias && alias_len > 0) {
                    to_lower_ascii((const char *)alias, alias_len, cand.alias_lc, sizeof(cand.alias_lc));
                }
                inspect_axes(d, &cand);
                int dup = 0;
                if (cand.has_wght) {
                    for (size_t r = 0; r < g_reg_count; r++) {
                        if (g_reg_fonts[r].has_wght && g_reg_fonts[r].italic == cand.italic &&
                            strcmp(g_reg_fonts[r].alias_lc, cand.alias_lc) == 0 &&
                            strcmp(g_reg_fonts[r].family_lc, cand.family_lc) == 0) {
                            dup = 1;
                            break;
                        }
                    }
                }
                if (!dup) {
                    cand.desc = (CTFontDescriptorRef)CFRetain(d);
                    g_reg_fonts[g_reg_count++] = cand;
                }
                ok = 1u;
            }
            if (ok) g_reg_gen++;
            pthread_mutex_unlock(&g_font_mu);
            CFRelease(descs);
        }
        if (reg && !ok) ok = 1u;
    }
    return ok;
}

uint32_t bd_c2d_list_system_fonts(uint8_t *out, size_t out_len) {
    uint32_t total = 0;
    @autoreleasepool {
        CFArrayRef fams = CTFontManagerCopyAvailableFontFamilyNames();
        if (!fams) return 0u;
        NSArray<NSString *> *sorted = [(__bridge NSArray<NSString *> *)fams
            sortedArrayUsingSelector:@selector(localizedCaseInsensitiveCompare:)];
        for (NSString *name in sorted) {
            const char *u = name.UTF8String;
            if (!u || !u[0] || u[0] == '.') continue;
            size_t n = strlen(u);
            if (out && (size_t)total + n + 1 <= out_len) {
                memcpy(out + total, u, n);
                out[total + n] = '\n';
            }
            total += (uint32_t)(n + 1);
        }
        CFRelease(fams);
    }
    return total;
}

// ---- Surface & state --------------------------------------------------------

typedef enum { FILL_SOLID = 0, FILL_LINEAR = 1, FILL_RADIAL = 2 } FillKind;

typedef struct C2dState {
    CGAffineTransform ctm;
    FillKind          fill_kind;
    CGFloat           fill[4];
    CGGradientRef     grad;
    CGPoint           g0, g1;
    CGFloat           gr0, gr1;
    CGFloat           stroke[4];
    CGFloat           line_width;
    CGLineCap         line_cap;
    CGLineJoin        line_join;
    CGFloat           dash[2];
    int               has_dash;
    CGFloat           dash_offset;
    CGFloat           alpha;
    CGBlendMode       blend;
    CGFloat           shadow_blur, shadow_ox, shadow_oy;
    CGFloat           shadow_col[4];
    uint32_t          text_align;
    uint32_t          text_baseline;
    CGFloat           letter_spacing;
    char              families[256];
    size_t            fam_len;
    char              features[128];
    size_t            feat_len;
    char              axes[BD_C2D_AXES_CAP];
    size_t            axes_len;
    float             font_size;
    uint32_t          font_weight;
    uint32_t          font_flags;
    CTFontRef         font;
} C2dState;

typedef struct BdC2d {
    uint32_t         w, h, stride;
    uint8_t         *pixels;
    size_t           cap_bytes;
    CGContextRef     ctx;
    CGMutablePathRef path;
    C2dState         stack[BD_C2D_MAX_STACK];
    int              top;
    int              cg_depth;
} BdC2d;

static void state_init_default(C2dState *st) {
    memset(st, 0, sizeof(*st));
    st->ctm = CGAffineTransformIdentity;
    st->fill_kind = FILL_SOLID;
    st->fill[3] = 1.0;
    st->stroke[3] = 1.0;
    st->line_width = 1.0;
    st->line_cap = kCGLineCapButt;
    st->line_join = kCGLineJoinMiter;
    st->alpha = 1.0;
    st->blend = kCGBlendModeNormal;
    memcpy(st->families, "sans-serif", 10);
    st->fam_len = 10;
    st->font_size = 10.0f;
    st->font_weight = 400u;
}

static void state_release(C2dState *st) {
    if (st->grad) { CGGradientRelease(st->grad); st->grad = NULL; }
    if (st->font) { CFRelease(st->font); st->font = NULL; }
}

static void state_copy(C2dState *dst, const C2dState *src) {
    *dst = *src;
    if (dst->grad) CGGradientRetain(dst->grad);
    if (dst->font) CFRetain(dst->font);
}

static CTFontRef state_font(C2dState *st) {
    if (!st->font) {
        st->font = resolve_font((const uint8_t *)st->families, st->fam_len,
                                st->font_size, st->font_weight, st->font_flags,
                                (const uint8_t *)st->features, st->feat_len,
                                (const uint8_t *)st->axes, st->axes_len);
    }
    return st->font;
}

static void apply_common(CGContextRef ctx, const C2dState *st) {
    CGContextSetAlpha(ctx, st->alpha);
    CGContextSetBlendMode(ctx, st->blend);
    if (st->shadow_col[3] > 0.0001 &&
        (st->shadow_blur > 0.0001 || fabs(st->shadow_ox) > 0.0001 || fabs(st->shadow_oy) > 0.0001)) {
        CGColorRef sc = CGColorCreate(get_srgb(), st->shadow_col);
        // CGBitmapContext shadow offset is in base coordinates (+Y up).
        CGContextSetShadowWithColor(ctx, CGSizeMake(st->shadow_ox, -st->shadow_oy), st->shadow_blur, sc);
        if (sc) CGColorRelease(sc);
    }
}

static void apply_stroke(CGContextRef ctx, const C2dState *st) {
    CGContextSetRGBStrokeColor(ctx, st->stroke[0], st->stroke[1], st->stroke[2], st->stroke[3]);
    CGContextSetLineWidth(ctx, st->line_width > 0.0 ? st->line_width : 0.0001);
    CGContextSetLineCap(ctx, st->line_cap);
    CGContextSetLineJoin(ctx, st->line_join);
    CGContextSetMiterLimit(ctx, 10.0);
    if (st->has_dash) {
        CGContextSetLineDash(ctx, st->dash_offset, st->dash, 2);
    } else {
        CGContextSetLineDash(ctx, 0.0, NULL, 0);
    }
}

static void draw_gradient(CGContextRef ctx, const C2dState *st) {
    if (!st->grad) return;
    CGGradientDrawingOptions opts = kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation;
    if (st->fill_kind == FILL_LINEAR) {
        CGContextDrawLinearGradient(ctx, st->grad, st->g0, st->g1, opts);
    } else if (st->fill_kind == FILL_RADIAL) {
        CGContextDrawRadialGradient(ctx, st->grad, st->g0, st->gr0, st->g1, st->gr1, opts);
    }
}

static int rebuild_ctx(BdC2d *s, uint32_t w, uint32_t h) {
    if (w == 0) w = 1;
    if (h == 0) h = 1;
    if (w > 16384 || h > 16384) return 0;
    uint32_t stride = w * 4u;
    size_t need = (size_t)stride * (size_t)h;
    if (need > s->cap_bytes) {
        uint8_t *np = (uint8_t *)calloc(1, need);
        if (!np) return 0;
        free(s->pixels);
        s->pixels = np;
        s->cap_bytes = need;
    } else {
        memset(s->pixels, 0, need);
    }
    if (s->ctx) { CGContextRelease(s->ctx); s->ctx = NULL; }
    CGBitmapInfo bi = (CGBitmapInfo)kCGImageAlphaPremultipliedLast | (CGBitmapInfo)kCGBitmapByteOrder32Big;
    s->ctx = CGBitmapContextCreate(s->pixels, w, h, 8, stride, get_srgb(), bi);
    if (!s->ctx) return 0;
    s->w = w;
    s->h = h;
    s->stride = stride;
    CGContextSetAllowsAntialiasing(s->ctx, true);
    CGContextSetShouldAntialias(s->ctx, true);
    CGContextSetAllowsFontSmoothing(s->ctx, false);
    CGContextSetShouldSmoothFonts(s->ctx, false);
    CGContextSetAllowsFontSubpixelPositioning(s->ctx, true);
    CGContextSetShouldSubpixelPositionFonts(s->ctx, true);
    CGContextSetAllowsFontSubpixelQuantization(s->ctx, true);
    CGContextSetShouldSubpixelQuantizeFonts(s->ctx, true);
    // Flip to top-left origin (+Y down) so row 0 is the top scanline.
    CGContextTranslateCTM(s->ctx, 0.0, (CGFloat)h);
    CGContextScaleCTM(s->ctx, 1.0, -1.0);
    CGContextSaveGState(s->ctx);
    s->cg_depth = 1;

    for (int i = 0; i <= s->top; i++) state_release(&s->stack[i]);
    s->top = 0;
    state_init_default(&s->stack[0]);
    if (s->path) CGPathRelease(s->path);
    s->path = CGPathCreateMutable();
    return 1;
}

uint64_t bd_c2d_create(uint32_t w, uint32_t h) {
    BdC2d *s = (BdC2d *)calloc(1, sizeof(BdC2d));
    if (!s) return 0;
    s->top = -1;
    if (!rebuild_ctx(s, w, h)) {
        free(s->pixels);
        free(s);
        return 0;
    }
    return H(s);
}

void bd_c2d_destroy(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    for (int i = 0; i <= s->top; i++) state_release(&s->stack[i]);
    if (s->path) CGPathRelease(s->path);
    if (s->ctx) CGContextRelease(s->ctx);
    free(s->pixels);
    free(s);
}

uint32_t bd_c2d_resize(uint64_t hs, uint32_t w, uint32_t h, uint32_t grow_only) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return 0u;
    if (w == 0) w = 1;
    if (h == 0) h = 1;
    if (grow_only) {
        if (s->w >= w && s->h >= h && s->ctx) return 1u;
        uint32_t nw = s->w > w ? s->w : w;
        uint32_t nh = s->h > h ? s->h : h;
        return rebuild_ctx(s, nw, nh) ? 1u : 0u;
    }
    if (s->w == w && s->h == h && s->ctx) return 1u;
    return rebuild_ctx(s, w, h) ? 1u : 0u;
}

void bd_c2d_reset_state(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx) return;
    while (s->cg_depth > 0) {
        CGContextRestoreGState(s->ctx);
        s->cg_depth--;
    }
    CGContextSaveGState(s->ctx);
    s->cg_depth = 1;
    for (int i = 0; i <= s->top; i++) state_release(&s->stack[i]);
    s->top = 0;
    state_init_default(&s->stack[0]);
    if (s->path) CGPathRelease(s->path);
    s->path = CGPathCreateMutable();
}

uint32_t bd_c2d_width(uint64_t hs) { return hs ? P(BdC2d *, hs)->w : 0u; }
uint32_t bd_c2d_height(uint64_t hs) { return hs ? P(BdC2d *, hs)->h : 0u; }
uint32_t bd_c2d_stride(uint64_t hs) { return hs ? P(BdC2d *, hs)->stride : 0u; }
uint64_t bd_c2d_pixels_ptr(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx) return 0;
    CGContextFlush(s->ctx);
    return H(s->pixels);
}
uint32_t bd_c2d_native_is_bgra(void) { return 0u; }
uint64_t bd_c2d_pixels_ptr_native(uint64_t hs) { return bd_c2d_pixels_ptr(hs); }
uint32_t bd_c2d_native_stride(uint64_t hs) { return bd_c2d_stride(hs); }
void     bd_c2d_pixels_unlock(uint64_t hs) { (void)hs; }

void bd_c2d_save(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx || s->top + 1 >= BD_C2D_MAX_STACK) return;
    CGContextSaveGState(s->ctx);
    s->cg_depth++;
    state_copy(&s->stack[s->top + 1], &s->stack[s->top]);
    s->top++;
}

void bd_c2d_restore(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx || s->top <= 0) return;
    state_release(&s->stack[s->top]);
    s->top--;
    if (s->cg_depth > 1) {
        CGContextRestoreGState(s->ctx);
        s->cg_depth--;
    }
}

void bd_c2d_translate(uint64_t hs, float tx, float ty) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    s->stack[s->top].ctm = CGAffineTransformTranslate(s->stack[s->top].ctm, tx, ty);
}

void bd_c2d_rotate(uint64_t hs, float rad) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    s->stack[s->top].ctm = CGAffineTransformRotate(s->stack[s->top].ctm, rad);
}

void bd_c2d_scale(uint64_t hs, float sx, float sy) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    s->stack[s->top].ctm = CGAffineTransformScale(s->stack[s->top].ctm, sx, sy);
}

void bd_c2d_transform(uint64_t hs, float a, float b, float c, float d, float e, float f) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    CGAffineTransform m = CGAffineTransformMake(a, b, c, d, e, f);
    s->stack[s->top].ctm = CGAffineTransformConcat(m, s->stack[s->top].ctm);
}

void bd_c2d_set_transform(uint64_t hs, float a, float b, float c, float d, float e, float f) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    s->stack[s->top].ctm = CGAffineTransformMake(a, b, c, d, e, f);
}

void bd_c2d_clear_rect(uint64_t hs, float x, float y, float w, float h) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx || w == 0.0f || h == 0.0f) return;
    C2dState *st = &s->stack[s->top];
    CGContextSaveGState(s->ctx);
    CGContextConcatCTM(s->ctx, st->ctm);
    CGContextClearRect(s->ctx, CGRectMake(x, y, w, h));
    CGContextRestoreGState(s->ctx);
}

void bd_c2d_fill_rect(uint64_t hs, float x, float y, float w, float h) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx || w == 0.0f || h == 0.0f) return;
    C2dState *st = &s->stack[s->top];
    CGContextSaveGState(s->ctx);
    apply_common(s->ctx, st);
    CGContextConcatCTM(s->ctx, st->ctm);
    CGRect r = CGRectMake(x, y, w, h);
    if (st->fill_kind == FILL_SOLID) {
        CGContextSetRGBFillColor(s->ctx, st->fill[0], st->fill[1], st->fill[2], st->fill[3]);
        CGContextFillRect(s->ctx, r);
    } else {
        CGContextClipToRect(s->ctx, r);
        draw_gradient(s->ctx, st);
    }
    CGContextRestoreGState(s->ctx);
}

void bd_c2d_stroke_rect(uint64_t hs, float x, float y, float w, float h) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx) return;
    C2dState *st = &s->stack[s->top];
    CGContextSaveGState(s->ctx);
    apply_common(s->ctx, st);
    CGContextConcatCTM(s->ctx, st->ctm);
    apply_stroke(s->ctx, st);
    CGContextStrokeRect(s->ctx, CGRectMake(x, y, w, h));
    CGContextRestoreGState(s->ctx);
}

void bd_c2d_begin_path(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    if (s->path) CGPathRelease(s->path);
    s->path = CGPathCreateMutable();
}

void bd_c2d_close_path(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path || CGPathIsEmpty(s->path)) return;
    CGPathCloseSubpath(s->path);
}

void bd_c2d_move_to(uint64_t hs, float x, float y) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path || !isfinite(x) || !isfinite(y)) return;
    CGPathMoveToPoint(s->path, &s->stack[s->top].ctm, x, y);
}

void bd_c2d_line_to(uint64_t hs, float x, float y) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path || !isfinite(x) || !isfinite(y)) return;
    if (CGPathIsEmpty(s->path)) CGPathMoveToPoint(s->path, &s->stack[s->top].ctm, x, y);
    else CGPathAddLineToPoint(s->path, &s->stack[s->top].ctm, x, y);
}

void bd_c2d_quad_to(uint64_t hs, float cx, float cy, float x, float y) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path) return;
    if (CGPathIsEmpty(s->path)) CGPathMoveToPoint(s->path, &s->stack[s->top].ctm, cx, cy);
    CGPathAddQuadCurveToPoint(s->path, &s->stack[s->top].ctm, cx, cy, x, y);
}

void bd_c2d_bezier_to(uint64_t hs, float c1x, float c1y, float c2x, float c2y, float x, float y) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path) return;
    if (CGPathIsEmpty(s->path)) CGPathMoveToPoint(s->path, &s->stack[s->top].ctm, c1x, c1y);
    CGPathAddCurveToPoint(s->path, &s->stack[s->top].ctm, c1x, c1y, c2x, c2y, x, y);
}

static void add_arc_with_tf(CGMutablePathRef path, const CGAffineTransform *m,
                            double x, double y, double r, double start, double end, int ccw) {
    if (r < 0.0 || !isfinite(x) || !isfinite(y) || !isfinite(r) || !isfinite(start) || !isfinite(end)) return;
    double sweep = ccw ? (start - end) : (end - start);
    if (sweep >= BD_C2D_TWO_PI - 1e-6) {
        double mid = ccw ? (start - M_PI) : (start + M_PI);
        double fin = ccw ? (start - BD_C2D_TWO_PI) : (start + BD_C2D_TWO_PI);
        CGPathAddArc(path, m, x, y, r, start, mid, ccw != 0);
        CGPathAddArc(path, m, x, y, r, mid, fin, ccw != 0);
        return;
    }
    CGPathAddArc(path, m, x, y, r, start, end, ccw != 0);
}

void bd_c2d_arc(uint64_t hs, float x, float y, float r, float start, float end, uint32_t ccw) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path) return;
    add_arc_with_tf(s->path, &s->stack[s->top].ctm, x, y, r, start, end, ccw != 0);
}

void bd_c2d_ellipse(uint64_t hs, float x, float y, float rx, float ry, float rot, float start, float end, uint32_t ccw) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path || rx < 0.0f || ry < 0.0f) return;
    CGAffineTransform m = s->stack[s->top].ctm;
    m = CGAffineTransformTranslate(m, x, y);
    m = CGAffineTransformRotate(m, rot);
    m = CGAffineTransformScale(m, rx, ry);
    add_arc_with_tf(s->path, &m, 0.0, 0.0, 1.0, start, end, ccw != 0);
}

void bd_c2d_rect(uint64_t hs, float x, float y, float w, float h) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path) return;
    CGPathAddRect(s->path, &s->stack[s->top].ctm, CGRectMake(x, y, w, h));
}

void bd_c2d_round_rect(uint64_t hs, float x, float y, float w, float h, float tl, float tr, float br, float bl) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->path) return;
    if (w < 0.0f) { x += w; w = -w; }
    if (h < 0.0f) { y += h; h = -h; }
    if (w <= 0.0f || h <= 0.0f) return;
    double r0 = tl > 0.0f ? tl : 0.0;
    double r1 = tr > 0.0f ? tr : 0.0;
    double r2 = br > 0.0f ? br : 0.0;
    double r3 = bl > 0.0f ? bl : 0.0;
    double sc = 1.0;
    if (r0 + r1 > w) sc = fmin(sc, w / (r0 + r1));
    if (r2 + r3 > w) sc = fmin(sc, w / (r2 + r3));
    if (r0 + r3 > h) sc = fmin(sc, h / (r0 + r3));
    if (r1 + r2 > h) sc = fmin(sc, h / (r1 + r2));
    r0 *= sc; r1 *= sc; r2 *= sc; r3 *= sc;
    const CGAffineTransform *m = &s->stack[s->top].ctm;
    if (r0 <= 0.001 && r1 <= 0.001 && r2 <= 0.001 && r3 <= 0.001) {
        CGPathAddRect(s->path, m, CGRectMake(x, y, w, h));
        return;
    }
    CGPathMoveToPoint(s->path, m, x + r0, y);
    CGPathAddLineToPoint(s->path, m, x + w - r1, y);
    if (r1 > 0.0) CGPathAddArc(s->path, m, x + w - r1, y + r1, r1, -M_PI_2, 0.0, false);
    CGPathAddLineToPoint(s->path, m, x + w, y + h - r2);
    if (r2 > 0.0) CGPathAddArc(s->path, m, x + w - r2, y + h - r2, r2, 0.0, M_PI_2, false);
    CGPathAddLineToPoint(s->path, m, x + r3, y + h);
    if (r3 > 0.0) CGPathAddArc(s->path, m, x + r3, y + h - r3, r3, M_PI_2, M_PI, false);
    CGPathAddLineToPoint(s->path, m, x, y + r0);
    if (r0 > 0.0) CGPathAddArc(s->path, m, x + r0, y + r0, r0, M_PI, 1.5 * M_PI, false);
    CGPathCloseSubpath(s->path);
}

void bd_c2d_fill(uint64_t hs, uint32_t evenodd) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx || !s->path || CGPathIsEmpty(s->path)) return;
    C2dState *st = &s->stack[s->top];
    CGContextSaveGState(s->ctx);
    apply_common(s->ctx, st);
    CGContextBeginPath(s->ctx);
    CGContextAddPath(s->ctx, s->path);
    if (st->fill_kind == FILL_SOLID) {
        CGContextSetRGBFillColor(s->ctx, st->fill[0], st->fill[1], st->fill[2], st->fill[3]);
        if (evenodd) CGContextEOFillPath(s->ctx);
        else CGContextFillPath(s->ctx);
    } else {
        if (evenodd) CGContextEOClip(s->ctx);
        else CGContextClip(s->ctx);
        CGContextConcatCTM(s->ctx, st->ctm);
        draw_gradient(s->ctx, st);
    }
    CGContextRestoreGState(s->ctx);
}

void bd_c2d_stroke(uint64_t hs) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx || !s->path || CGPathIsEmpty(s->path)) return;
    C2dState *st = &s->stack[s->top];
    CGContextSaveGState(s->ctx);
    apply_common(s->ctx, st);
    // Add the device-space path while CTM is base, then apply user CTM for stroke width/dash.
    CGContextBeginPath(s->ctx);
    CGContextAddPath(s->ctx, s->path);
    CGContextConcatCTM(s->ctx, st->ctm);
    apply_stroke(s->ctx, st);
    CGContextStrokePath(s->ctx);
    CGContextRestoreGState(s->ctx);
}

void bd_c2d_clip(uint64_t hs, uint32_t evenodd) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx || !s->path) return;
    CGContextBeginPath(s->ctx);
    if (CGPathIsEmpty(s->path)) {
        CGContextClipToRect(s->ctx, CGRectZero);
        return;
    }
    CGContextAddPath(s->ctx, s->path);
    if (evenodd) CGContextEOClip(s->ctx);
    else CGContextClip(s->ctx);
}

void bd_c2d_set_fill_rgba(uint64_t hs, float r, float g, float b, float a) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    C2dState *st = &s->stack[s->top];
    if (st->grad) { CGGradientRelease(st->grad); st->grad = NULL; }
    st->fill_kind = FILL_SOLID;
    st->fill[0] = r; st->fill[1] = g; st->fill[2] = b; st->fill[3] = a;
}

void bd_c2d_set_stroke_rgba(uint64_t hs, float r, float g, float b, float a) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    C2dState *st = &s->stack[s->top];
    st->stroke[0] = r; st->stroke[1] = g; st->stroke[2] = b; st->stroke[3] = a;
}

static CGGradientRef make_grad(const float *stops, size_t stops_len, uint32_t count) {
    if (!stops || count == 0 || stops_len < (size_t)count * 5u) return NULL;
    if (count > 256) count = 256;
    CGFloat *locs = (CGFloat *)malloc(sizeof(CGFloat) * count);
    CGFloat *cols = (CGFloat *)malloc(sizeof(CGFloat) * count * 4u);
    if (!locs || !cols) { free(locs); free(cols); return NULL; }
    for (uint32_t i = 0; i < count; i++) {
        locs[i] = stops[i * 5u + 0u];
        cols[i * 4u + 0u] = stops[i * 5u + 1u];
        cols[i * 4u + 1u] = stops[i * 5u + 2u];
        cols[i * 4u + 2u] = stops[i * 5u + 3u];
        cols[i * 4u + 3u] = stops[i * 5u + 4u];
    }
    CGGradientRef g = CGGradientCreateWithColorComponents(get_srgb(), cols, locs, count);
    free(locs);
    free(cols);
    return g;
}

void bd_c2d_set_fill_linear_grad(uint64_t hs, float x0, float y0, float x1, float y1,
                                 const float *stops, size_t stops_len, uint32_t count) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    C2dState *st = &s->stack[s->top];
    if (st->grad) { CGGradientRelease(st->grad); st->grad = NULL; }
    st->grad = make_grad(stops, stops_len, count);
    st->fill_kind = st->grad ? FILL_LINEAR : FILL_SOLID;
    st->g0 = CGPointMake(x0, y0);
    st->g1 = CGPointMake(x1, y1);
}

void bd_c2d_set_fill_radial_grad(uint64_t hs, float x0, float y0, float r0, float x1, float y1, float r1,
                                 const float *stops, size_t stops_len, uint32_t count) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    C2dState *st = &s->stack[s->top];
    if (st->grad) { CGGradientRelease(st->grad); st->grad = NULL; }
    st->grad = make_grad(stops, stops_len, count);
    st->fill_kind = st->grad ? FILL_RADIAL : FILL_SOLID;
    st->g0 = CGPointMake(x0, y0);
    st->g1 = CGPointMake(x1, y1);
    st->gr0 = r0 > 0.0f ? r0 : 0.0;
    st->gr1 = r1 > 0.0f ? r1 : 0.0;
}

void bd_c2d_set_line_width(uint64_t hs, float w) {
    if (hs && isfinite(w) && w > 0.0f) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].line_width = w;
}

void bd_c2d_set_line_cap(uint64_t hs, uint32_t cap) {
    if (!hs) return;
    BdC2d *s = P(BdC2d *, hs);
    s->stack[s->top].line_cap = cap == 1 ? kCGLineCapRound : (cap == 2 ? kCGLineCapSquare : kCGLineCapButt);
}

void bd_c2d_set_line_join(uint64_t hs, uint32_t join) {
    if (!hs) return;
    BdC2d *s = P(BdC2d *, hs);
    s->stack[s->top].line_join = join == 1 ? kCGLineJoinRound : (join == 2 ? kCGLineJoinBevel : kCGLineJoinMiter);
}

void bd_c2d_set_line_dash(uint64_t hs, float a, float b) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    if ((a <= 0.0f && b <= 0.0f) || !isfinite(a) || !isfinite(b)) {
        st->has_dash = 0;
        st->dash[0] = st->dash[1] = 0.0;
    } else {
        st->has_dash = 1;
        st->dash[0] = a > 0.0f ? a : 0.0;
        st->dash[1] = b > 0.0f ? b : 0.0;
    }
}

void bd_c2d_set_line_dash_offset(uint64_t hs, float off) {
    if (hs && isfinite(off)) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].dash_offset = off;
}

void bd_c2d_set_global_alpha(uint64_t hs, float a) {
    if (!hs || !isfinite(a)) return;
    if (a < 0.0f) a = 0.0f;
    if (a > 1.0f) a = 1.0f;
    P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].alpha = a;
}

void bd_c2d_set_composite(uint64_t hs, uint32_t op) {
    if (!hs) return;
    CGBlendMode m = kCGBlendModeNormal;
    switch (op) {
        case BD_C2D_COMP_SOURCE_IN:   m = kCGBlendModeSourceIn; break;
        case BD_C2D_COMP_SOURCE_OUT:  m = kCGBlendModeSourceOut; break;
        case BD_C2D_COMP_SOURCE_ATOP: m = kCGBlendModeSourceAtop; break;
        case BD_C2D_COMP_DEST_OVER:   m = kCGBlendModeDestinationOver; break;
        case BD_C2D_COMP_DEST_IN:     m = kCGBlendModeDestinationIn; break;
        case BD_C2D_COMP_DEST_OUT:    m = kCGBlendModeDestinationOut; break;
        case BD_C2D_COMP_DEST_ATOP:   m = kCGBlendModeDestinationAtop; break;
        case BD_C2D_COMP_LIGHTER:     m = kCGBlendModePlusLighter; break;
        case BD_C2D_COMP_COPY:        m = kCGBlendModeCopy; break;
        case BD_C2D_COMP_XOR:         m = kCGBlendModeXOR; break;
        case BD_C2D_COMP_MULTIPLY:    m = kCGBlendModeMultiply; break;
        case BD_C2D_COMP_SCREEN:      m = kCGBlendModeScreen; break;
        case BD_C2D_COMP_OVERLAY:     m = kCGBlendModeOverlay; break;
        case BD_C2D_COMP_DARKEN:      m = kCGBlendModeDarken; break;
        case BD_C2D_COMP_LIGHTEN:     m = kCGBlendModeLighten; break;
        case BD_C2D_COMP_DIFFERENCE:  m = kCGBlendModeDifference; break;
        default:                      m = kCGBlendModeNormal; break;
    }
    P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].blend = m;
}

void bd_c2d_set_shadow(uint64_t hs, float blur, float ox, float oy, float r, float g, float b, float a) {
    if (!hs) return;
    C2dState *st = &P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top];
    st->shadow_blur = (isfinite(blur) && blur > 0.0f) ? blur : 0.0;
    st->shadow_ox = isfinite(ox) ? ox : 0.0;
    st->shadow_oy = isfinite(oy) ? oy : 0.0;
    st->shadow_col[0] = r; st->shadow_col[1] = g; st->shadow_col[2] = b; st->shadow_col[3] = a;
}

void bd_c2d_put_rgba(uint64_t hs, uint32_t x, uint32_t y, uint32_t w, uint32_t h,
                     const uint8_t *rgba, size_t len) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->pixels || !rgba || w == 0 || h == 0 || x >= s->w || y >= s->h) return;
    CGContextFlush(s->ctx);
    uint32_t cw = (x + w > s->w) ? (s->w - x) : w;
    uint32_t ch = (y + h > s->h) ? (s->h - y) : h;
    for (uint32_t row = 0; row < ch; row++) {
        size_t soff = (size_t)row * w * 4u;
        if (soff >= len) break;
        uint8_t *dst = s->pixels + (size_t)(y + row) * s->stride + (size_t)x * 4u;
        for (uint32_t col = 0; col < cw; col++) {
            size_t si = soff + (size_t)col * 4u;
            if (si + 3u >= len) break;
            uint32_t r = rgba[si + 0], g = rgba[si + 1], b = rgba[si + 2], a = rgba[si + 3];
            dst[col * 4u + 0] = (uint8_t)((r * a + 127u) / 255u);
            dst[col * 4u + 1] = (uint8_t)((g * a + 127u) / 255u);
            dst[col * 4u + 2] = (uint8_t)((b * a + 127u) / 255u);
            dst[col * 4u + 3] = (uint8_t)a;
        }
    }
}

void bd_c2d_draw_surface(uint64_t hdst, uint64_t hsrc, float dx, float dy, float dw, float dh) {
    BdC2d *dst = P(BdC2d *, hdst);
    BdC2d *src = P(BdC2d *, hsrc);
    if (!dst || !src || !dst->ctx || !src->ctx || dw == 0.0f || dh == 0.0f) return;
    CGImageRef img = CGBitmapContextCreateImage(src->ctx);
    if (!img) return;
    C2dState *st = &dst->stack[dst->top];
    CGContextSaveGState(dst->ctx);
    apply_common(dst->ctx, st);
    CGContextConcatCTM(dst->ctx, st->ctm);
    // Flip locally because CGContextDrawImage expects +Y up while dst is +Y down.
    CGContextTranslateCTM(dst->ctx, dx, dy + dh);
    CGContextScaleCTM(dst->ctx, 1.0, -1.0);
    CGContextDrawImage(dst->ctx, CGRectMake(0.0, 0.0, dw, dh), img);
    CGContextRestoreGState(dst->ctx);
    CGImageRelease(img);
}

void bd_c2d_set_font(uint64_t hs, const uint8_t *families, size_t fam_len,
                     float size_px, uint32_t weight, uint32_t flags,
                     const uint8_t *features, size_t feat_len,
                     const uint8_t *axes, size_t axes_len) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    C2dState *st = &s->stack[s->top];
    size_t fn = fam_len < sizeof(st->families) - 1 ? fam_len : sizeof(st->families) - 1;
    if (families && fn > 0) memcpy(st->families, families, fn);
    st->families[fn] = '\0';
    st->fam_len = fn;
    st->font_size = size_px;
    st->font_weight = weight;
    st->font_flags = flags;
    if (features && feat_len > 0) {
        size_t tn = feat_len < sizeof(st->features) - 1 ? feat_len : sizeof(st->features) - 1;
        memcpy(st->features, features, tn);
        st->features[tn] = '\0';
        st->feat_len = tn;
    }
    size_t an = axes ? (axes_len < sizeof(st->axes) - 1 ? axes_len : sizeof(st->axes) - 1) : 0;
    if (an > 0) memcpy(st->axes, axes, an);
    st->axes_len = an;
    if (st->font) { CFRelease(st->font); st->font = NULL; }
}

void bd_c2d_set_font_features(uint64_t hs, const uint8_t *features, size_t feat_len) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s) return;
    C2dState *st = &s->stack[s->top];
    size_t tn = (features && feat_len > 0) ? (feat_len < sizeof(st->features) - 1 ? feat_len : sizeof(st->features) - 1) : 0;
    if (tn == st->feat_len && (tn == 0 || memcmp(st->features, features, tn) == 0)) return;
    if (tn > 0) memcpy(st->features, features, tn);
    st->features[tn] = '\0';
    st->feat_len = tn;
    if (st->font) { CFRelease(st->font); st->font = NULL; }
}

void bd_c2d_set_text_align(uint64_t hs, uint32_t align) {
    if (hs) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].text_align = align;
}

void bd_c2d_set_text_baseline(uint64_t hs, uint32_t baseline) {
    if (hs) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].text_baseline = baseline;
}

void bd_c2d_set_letter_spacing(uint64_t hs, float px) {
    if (hs && isfinite(px)) P(BdC2d *, hs)->stack[P(BdC2d *, hs)->top].letter_spacing = px;
}

static CTLineRef make_line(CTFontRef font, const uint8_t *text, size_t len,
                           CGFloat letter_spacing, int use_ctx_color) {
    NSString *str = [[NSString alloc] initWithBytes:text length:len encoding:NSUTF8StringEncoding];
    if (!str) {
        // Fallback for malformed UTF-8.
        str = [[NSString alloc] initWithBytes:text length:len encoding:NSISOLatin1StringEncoding];
    }
    if (!str || str.length == 0) return NULL;
    NSMutableDictionary *attrs = [NSMutableDictionary dictionaryWithCapacity:3];
    attrs[(__bridge id)kCTFontAttributeName] = (__bridge id)font;
    if (use_ctx_color) {
        attrs[(__bridge id)kCTForegroundColorFromContextAttributeName] = @YES;
    }
    if (fabs(letter_spacing) > 1e-4) {
        attrs[(__bridge id)kCTKernAttributeName] = @(letter_spacing);
    }
    NSAttributedString *as = [[NSAttributedString alloc] initWithString:str attributes:attrs];
    return CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)as);
}

void bd_c2d_draw_text(uint64_t hs, const uint8_t *text, size_t len, float x, float y, uint32_t is_stroke) {
    BdC2d *s = P(BdC2d *, hs);
    if (!s || !s->ctx || !text || len == 0) return;
    C2dState *st = &s->stack[s->top];
    CTFontRef font = state_font(st);
    if (!font) return;
    @autoreleasepool {
        CTLineRef line = make_line(font, text, len, st->letter_spacing, 1);
        if (!line) return;
        CGFloat ascent = CTFontGetAscent(font);
        CGFloat descent = CTFontGetDescent(font);
        double width = 0.0;
        if (st->text_align != BD_C2D_ALIGN_LEFT) {
            width = CTLineGetTypographicBounds(line, NULL, NULL, NULL);
        }
        CGFloat dx = x;
        if (st->text_align == BD_C2D_ALIGN_CENTER) dx -= (CGFloat)(width * 0.5);
        else if (st->text_align == BD_C2D_ALIGN_RIGHT) dx -= (CGFloat)width;

        CGFloat by = y;
        if (st->text_baseline == BD_C2D_BASE_TOP) by += ascent;
        else if (st->text_baseline == BD_C2D_BASE_MIDDLE) by += (ascent - descent) * 0.5;
        else if (st->text_baseline == BD_C2D_BASE_BOTTOM) by -= descent;

        CGContextSaveGState(s->ctx);
        apply_common(s->ctx, st);
        CGContextConcatCTM(s->ctx, st->ctm);
        CGContextSetTextMatrix(s->ctx, CGAffineTransformMakeScale(1.0, -1.0));
        CGContextSetTextPosition(s->ctx, dx, by);
        if (is_stroke) {
            apply_stroke(s->ctx, st);
            CGContextSetTextDrawingMode(s->ctx, kCGTextStroke);
            CTLineDraw(line, s->ctx);
        } else if (st->fill_kind == FILL_SOLID) {
            CGContextSetRGBFillColor(s->ctx, st->fill[0], st->fill[1], st->fill[2], st->fill[3]);
            CGContextSetTextDrawingMode(s->ctx, kCGTextFill);
            CTLineDraw(line, s->ctx);
        } else if (st->grad) {
            // CTLineDraw saves and restores the graphics state internally, dropping kCGTextClip.
            // Mask the gradient with the drawn glyphs inside a transparency layer so the outer
            // alpha, blend mode, and shadow apply to the masked glyphs as a whole. The inner
            // layer keeps pixels outside a non-nested radial cone or degenerate gradient clear.
            CGContextBeginTransparencyLayer(s->ctx, NULL);
            CGContextSetRGBFillColor(s->ctx, 0.0, 0.0, 0.0, 1.0);
            CGContextSetTextDrawingMode(s->ctx, kCGTextFill);
            CTLineDraw(line, s->ctx);
            CGContextSetBlendMode(s->ctx, kCGBlendModeSourceIn);
            CGContextBeginTransparencyLayer(s->ctx, NULL);
            draw_gradient(s->ctx, st);
            CGContextEndTransparencyLayer(s->ctx);
            CGContextEndTransparencyLayer(s->ctx);
        }
        CGContextRestoreGState(s->ctx);
        CFRelease(line);
    }
}

uint32_t bd_c2d_measure_run(const uint8_t *families, size_t fam_len,
                            float size_px, uint32_t weight, uint32_t flags,
                            const uint8_t *features, size_t feat_len,
                            const uint8_t *axes, size_t axes_len,
                            const uint8_t *text, size_t text_len,
                            float letter_spacing, uint8_t *out, size_t out_len) {
    if (!out || out_len < 12) return 0u;
    CTFontRef font = resolve_font(families, fam_len, size_px, weight, flags, features, feat_len, axes, axes_len);
    if (!font) return 0u;
    float ascent = (float)CTFontGetAscent(font);
    float descent = (float)CTFontGetDescent(font);
    float width = 0.0f;
    if (text && text_len > 0) {
        @autoreleasepool {
            CGFloat ls = isfinite(letter_spacing) ? (CGFloat)letter_spacing : 0.0;
            CTLineRef line = make_line(font, text, text_len, ls, 0);
            if (line) {
                double w = CTLineGetTypographicBounds(line, NULL, NULL, NULL);
                if (isfinite(w) && w > 0.0) width = (float)w;
                CFRelease(line);
            }
        }
    }
    CFRelease(font);
    memcpy(out + 0, &width, 4);
    memcpy(out + 4, &ascent, 4);
    memcpy(out + 8, &descent, 4);
    return 12u;
}