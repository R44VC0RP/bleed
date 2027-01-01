#import <Cocoa/Cocoa.h>
#include <mach/mach.h>
#include <math.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/statvfs.h>
#include <sys/sysctl.h>
#include "os_abi.h"

extern void *blood_mac_nswindow(uint64_t host);
extern int32_t blood_mac_next_open_path(uint8_t *out, size_t cap);

int32_t bd_os_next_open_path(uint8_t *out, size_t cap) {
    return blood_mac_next_open_path(out, cap);
}

static NSString *utf8(const uint8_t *s, size_t n) {
    return n ? [[NSString alloc] initWithBytes:s length:n encoding:NSUTF8StringEncoding] : @"";
}

uint32_t bd_os_open_url(const uint8_t *url, size_t n) {
    @autoreleasepool {
        NSURL *u = [NSURL URLWithString:utf8(url, n)];
        return u.host.length && !u.user && !u.password &&
            ([u.scheme isEqualToString:@"https"] || [u.scheme isEqualToString:@"http"]) &&
            [NSWorkspace.sharedWorkspace openURL:u];
    }
}

static NSSavePanel *panel;
static NSArray<NSURL *> *files;
static NSUInteger current;

uint32_t bd_os_dialog(uint32_t kind, uint32_t multiple, const uint8_t *name, size_t n, const uint8_t *accept, size_t a) {
    @autoreleasepool {
        if (panel) return 0;
        files = nil;
        current = 0;
        if (kind == 2) {
            panel = NSSavePanel.savePanel;
            panel.nameFieldStringValue = utf8(name, n).lastPathComponent;
        } else {
            NSOpenPanel *open = NSOpenPanel.openPanel;
            open.canChooseDirectories = kind == 1;
            open.canChooseFiles = kind == 0;
            open.allowsMultipleSelection = multiple && !kind;
            open.resolvesAliases = NO;
            if (!kind && a) {
                NSMutableArray<NSString *> *extensions = [NSMutableArray array];
                for (NSString *pattern in [utf8(accept, a) componentsSeparatedByString:@";"]) {
                    if ([pattern hasPrefix:@"*."] && pattern.length > 2) [extensions addObject:[pattern substringFromIndex:2]];
                }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                if (extensions.count) open.allowedFileTypes = extensions;
#pragma clang diagnostic pop
            }
            panel = open;
        }
        [panel beginWithCompletionHandler:^(NSModalResponse result) {
            if (result == NSModalResponseOK) {
                files = kind == 2 ? @[panel.URL] : ((NSOpenPanel *)panel).URLs;
            }
            panel = nil;
        }];
        return 1;
    }
}

int32_t bd_os_next_path(uint8_t *out, size_t cap) {
    @autoreleasepool {
        if (panel) return -1;
        while (current < files.count) {
            NSURL *url = files[current++];
            NSData *path = [url.path dataUsingEncoding:NSUTF8StringEncoding];
            if (url.isFileURL && path.length && path.length <= cap) {
                memcpy(out, path.bytes, path.length);
                return (int32_t)path.length;
            }
        }
        files = nil;
        return 0;
    }
}

static NSString *type_for(uint32_t k) {
    switch (k) {
    case 0: return NSPasteboardTypeString;
    case 1: return NSPasteboardTypeHTML;
    case 2: return @"public.svg-image";
    default: return NSPasteboardTypePNG;
    }
}

uint32_t bd_os_clip_write(const uint8_t *text, size_t t, const uint8_t *html, size_t h,
                          const uint8_t *svg, size_t s, const uint8_t *png, size_t p) {
    @autoreleasepool {
        NSPasteboard *pb = NSPasteboard.generalPasteboard;
        [pb clearContents];
        const uint8_t *data[] = {text, html, svg, png};
        const size_t sizes[] = {t, h, s, p};
        BOOL ok = NO;
        for (unsigned i = 0; i < 4; i++) if (sizes[i]) {
            ok |= [pb setData:[NSData dataWithBytes:data[i] length:sizes[i]] forType:type_for(i)];
        }
        return ok;
    }
}

uint32_t bd_os_clip_read(uint32_t k, uint8_t *out, size_t cap) {
    @autoreleasepool {
        NSPasteboard *pb = NSPasteboard.generalPasteboard;
        NSData *d = k == 0 ? [[pb stringForType:NSPasteboardTypeString] dataUsingEncoding:NSUTF8StringEncoding] :
                             [pb dataForType:type_for(k)];
        if (d.length > UINT32_MAX) return 0;
        if (d.length && d.length <= cap) memcpy(out, d.bytes, d.length);
        return (uint32_t)d.length;
    }
}

void bd_os_pump(void) {}

void bd_os_set_ui_host(uint64_t ui_host) { (void)ui_host; }

static id tb_monitor = nil;
static uint64_t tb_host = 0;
static BOOL tb_armed = NO;
static NSPoint tb_down_loc = {0.0, 0.0};
static NSRect tb_down_frame = {{0.0, 0.0}, {0.0, 0.0}};
static BOOL tb_pending = NO;
static float tb_x = 0.0f;
static float tb_y = 0.0f;
static float tb_h = 0.0f;

static BOOL tb_in_traffic_lights(NSWindow *win, NSPoint win_pt) {
    NSRect cluster = NSZeroRect;
    NSWindowButton btns[3] = { NSWindowCloseButton, NSWindowMiniaturizeButton, NSWindowZoomButton };
    for (int i = 0; i < 3; i++) {
        NSButton *b = [win standardWindowButton:btns[i]];
        if (!b || b.isHidden || !b.superview) continue;
        NSRect r = [b convertRect:b.bounds toView:nil];
        cluster = NSIsEmptyRect(cluster) ? r : NSUnionRect(cluster, r);
    }
    if (NSIsEmptyRect(cluster)) return NO;
    // Pad slightly so a near-miss in the gaps between the window buttons does not zoom.
    return NSPointInRect(win_pt, NSInsetRect(cluster, -4.0, -4.0));
}

static CGFloat tb_native_height(NSWindow *win) {
    CGFloat h = win.frame.size.height - NSMaxY(win.contentLayoutRect);
    return (isfinite(h) && h >= 28.0) ? h : 28.0;
}

static void tb_handle_event(NSEvent *e) {
    if (!tb_host || !e) return;
    NSWindow *win = (__bridge NSWindow *)blood_mac_nswindow(tb_host);
    if (!win) { tb_armed = NO; return; }
    NSEventType t = e.type;
    if (t == NSEventTypeLeftMouseDown) {
        tb_armed = NO;
        if (e.window != win || e.clickCount != 2) return;
        NSEventModifierFlags mods = NSEventModifierFlagCommand | NSEventModifierFlagShift |
                                    NSEventModifierFlagOption | NSEventModifierFlagControl;
        if ((e.modifierFlags & mods) != 0) return;
        if ((win.styleMask & NSWindowStyleMaskFullScreen) != 0 || win.attachedSheet != nil) return;
        NSView *cv = win.contentView;
        if (!cv) return;
        CGFloat bar_h = tb_native_height(win);
        NSPoint loc = e.locationInWindow;
        NSPoint pt = [cv convertPoint:loc fromView:nil];
        CGFloat y_top = cv.isFlipped ? pt.y : (cv.bounds.size.height - pt.y);
        if (!isfinite(pt.x) || !isfinite(y_top) || y_top < 0.0 || y_top >= bar_h) return;
        if (tb_in_traffic_lights(win, loc)) return;
        // Require the hit to land inside contentView so the top resize border (NSThemeFrame)
        // and native titlebar widgets keep AppKit's own handling.
        NSView *root = cv.superview ? cv.superview : cv;
        NSPoint rpt = root.superview ? [root.superview convertPoint:loc fromView:nil] : loc;
        NSView *hit = [root hitTest:rpt];
        if (!hit || ![hit isDescendantOf:cv]) return;
        tb_armed = YES;
        tb_down_loc = loc;
        tb_down_frame = win.frame;
    } else if (t == NSEventTypeLeftMouseDragged) {
        if (!tb_armed) return;
        if (e.window != win || !NSEqualRects(win.frame, tb_down_frame) ||
            hypot(e.locationInWindow.x - tb_down_loc.x, e.locationInWindow.y - tb_down_loc.y) > 3.0) {
            tb_armed = NO;
        }
    } else if (t == NSEventTypeLeftMouseUp) {
        if (!tb_armed) return;
        tb_armed = NO;
        if (e.window != win || !NSEqualRects(win.frame, tb_down_frame)) return;
        if ((win.styleMask & NSWindowStyleMaskFullScreen) != 0 || win.attachedSheet != nil) return;
        if (hypot(e.locationInWindow.x - tb_down_loc.x, e.locationInWindow.y - tb_down_loc.y) > 3.0) return;
        NSView *cv = win.contentView;
        if (!cv) return;
        NSPoint pt = [cv convertPoint:tb_down_loc fromView:nil];
        CGFloat y_top = cv.isFlipped ? pt.y : (cv.bounds.size.height - pt.y);
        tb_x = (float)pt.x;
        tb_y = (float)y_top;
        tb_h = (float)tb_native_height(win);
        tb_pending = YES;
    }
}

uint32_t bd_os_titlebar_poll(uint64_t ui_host, float *out, size_t cap) {
    @autoreleasepool {
        if (ui_host == 0) {
            if (tb_monitor) { [NSEvent removeMonitor:tb_monitor]; tb_monitor = nil; }
            tb_host = 0;
            tb_armed = NO;
            tb_pending = NO;
            return 0;
        }
        if (tb_host != ui_host) {
            tb_host = ui_host;
            tb_armed = NO;
            tb_pending = NO;
        }
        if (!tb_monitor) {
            NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp;
            tb_monitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask handler:^NSEvent *(NSEvent *e) {
                tb_handle_event(e);
                return e;
            }];
        }
        if (!tb_pending || !out || cap < 3) return 0;
        tb_pending = NO;
        out[0] = tb_x;
        out[1] = tb_y;
        out[2] = tb_h;
        return 1;
    }
}

void bd_os_titlebar_action(uint64_t ui_host) {
    @autoreleasepool {
        if (!ui_host) return;
        NSWindow *win = (__bridge NSWindow *)blood_mac_nswindow(ui_host);
        if (!win || (win.styleMask & NSWindowStyleMaskFullScreen) != 0 || win.attachedSheet != nil) return;
        NSString *action = [[NSUserDefaults standardUserDefaults] stringForKey:@"AppleActionOnDoubleClick"];
        if ([action isEqualToString:@"None"]) return;
        if ([action isEqualToString:@"Minimize"]) {
            if ((win.styleMask & NSWindowStyleMaskMiniaturizable) != 0 && !win.isMiniaturized) {
                [win performMiniaturize:nil];
            }
            return;
        }
        // "Maximize" (Zoom), "Fill" (macOS 15+), or unset default.
        if (win.isZoomable) {
            [win performZoom:nil];
        }
    }
}

static uint64_t mul_sat_u64(uint64_t a, uint64_t b) {
    if (a == 0u || b == 0u) return 0u;
    if (a > UINT64_MAX / b) return UINT64_MAX;
    return a * b;
}

uint32_t bd_os_mem_info(uint64_t *total_out, uint64_t *avail_out, uint64_t *rss_out) {
    if (total_out) *total_out = 0u;
    if (avail_out) *avail_out = 0u;
    if (rss_out) *rss_out = 0u;

    int mib[2] = { CTL_HW, HW_MEMSIZE };
    uint64_t total = 0u;
    size_t sz = sizeof(total);
    if (sysctl(mib, 2, &total, &sz, NULL, 0) != 0 || sz != sizeof(total) || total == 0u) {
        return 0u;
    }

    uint64_t avail = 0u;
    mach_port_t host = mach_host_self();
    if (host != MACH_PORT_NULL) {
        vm_size_t page_size = 0;
        vm_statistics64_data_t vm;
        mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
        if (host_page_size(host, &page_size) == KERN_SUCCESS && page_size > 0 &&
            host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count) == KERN_SUCCESS) {
            // XNU's free_count already includes speculative_count; avoid double-counting.
            uint64_t pages = (uint64_t)vm.free_count + (uint64_t)vm.inactive_count;
            avail = mul_sat_u64(pages, (uint64_t)page_size);
            if (avail > total) avail = total;
        }
        (void)mach_port_deallocate(mach_task_self(), host);
    }

    uint64_t rss = 0u;
    mach_task_basic_info_data_t ti;
    mach_msg_type_number_t tcount = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&ti, &tcount) == KERN_SUCCESS) {
        rss = (uint64_t)ti.resident_size;
    }

    if (total_out) *total_out = total;
    if (avail_out) *avail_out = avail;
    if (rss_out) *rss_out = rss;
    return 1u;
}

uint32_t bd_os_disk_free(const uint8_t *path, size_t n, uint64_t *free_out, uint64_t *total_out) {
    if (free_out) *free_out = 0u;
    if (total_out) *total_out = 0u;
    if (!path || n == 0u || n > 32768u || memchr(path, 0, n) != NULL) return 0u;

    char *cpath = (char *)malloc(n + 1u);
    if (!cpath) return 0u;
    memcpy(cpath, path, n);
    cpath[n] = '\0';

    struct statvfs st;
    int rc = statvfs(cpath, &st);
    free(cpath);
    if (rc != 0) return 0u;

    uint64_t unit = st.f_frsize ? (uint64_t)st.f_frsize : (uint64_t)st.f_bsize;
    if (unit == 0u) return 0u;
    if (free_out) *free_out = mul_sat_u64((uint64_t)st.f_bavail, unit);
    if (total_out) *total_out = mul_sat_u64((uint64_t)st.f_blocks, unit);
    return 1u;
}

// ---------------------------------------------------------------------------
// Display-only NSMenu bridge (bypasses pkg/ui's 512-node cap and keeps
// menu_bar_perform_key from swallowing editor shortcuts owned by handle_key).
// ---------------------------------------------------------------------------

#define BD_MENU_MAX_JSON_BYTES    1048576u
#define BD_MENU_MAX_NODES         4096u
#define BD_MENU_MAX_TOP_MENUS     32u
#define BD_MENU_MAX_DEPTH         8u
#define BD_MENU_MAX_JSON_DEPTH    32u
#define BD_MENU_MAX_LABEL_BYTES   256u
#define BD_MENU_MAX_KEY_BYTES     64u
#define BD_MENU_QUEUE_CAP         256u
#define BD_HANDOFF_MAX_NAME_BYTES 255u

enum {
    BD_EDIT_BIT_UNDO       = 1u << 0,
    BD_EDIT_BIT_REDO       = 1u << 1,
    BD_EDIT_BIT_CUT        = 1u << 2,
    BD_EDIT_BIT_COPY       = 1u << 3,
    BD_EDIT_BIT_PASTE      = 1u << 4,
    BD_EDIT_BIT_SELECT_ALL = 1u << 5,
};

typedef enum {
    BD_ROLE_NONE = 0,
    BD_ROLE_UNDO,
    BD_ROLE_REDO,
    BD_ROLE_CUT,
    BD_ROLE_COPY,
    BD_ROLE_PASTE,
    BD_ROLE_SELECT_ALL,
    BD_ROLE_MINIMIZE,
    BD_ROLE_ZOOM,
    BD_ROLE_CLOSE,
    BD_ROLE_FULLSCREEN,
} BdMenuRole;

typedef struct {
    uint32_t bit;
    BdMenuRole role;
    const char *label;
    const char *key;
    NSEventModifierFlags mask;
    SEL sel;
} BdStdEditSpec;

static pthread_mutex_t g_bd_menu_mu = PTHREAD_MUTEX_INITIALIZER;
static uint32_t g_bd_menu_q[BD_MENU_QUEUE_CAP];
static uint32_t g_bd_menu_q_head = 0u;
static uint32_t g_bd_menu_q_len = 0u;
static uint64_t g_bd_menu_gen = 0u;

// Main-thread-only AppKit state (retained cleanly under ARC).
static BOOL g_bd_menu_snapshotted = NO;
static NSMenuItem *g_bd_orig_app_item = nil;
static NSMenuItem *g_bd_orig_min_item = nil;
static NSMenuItem *g_bd_orig_zoom_item = nil;
static NSMenuItem *g_bd_orig_close_item = nil;
static NSData *g_bd_menu_last_json = nil;

static void bd_menu_post_wake(void) {
    if (!NSApp) return;
    NSEvent *wake = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
                                       location:NSZeroPoint
                                  modifierFlags:0
                                      timestamp:0
                                   windowNumber:0
                                        context:nil
                                        subtype:0
                                          data1:0
                                          data2:0];
    if (wake) [NSApp postEvent:wake atStart:NO];
}

static void bd_menu_enqueue(uint32_t cmd_id) {
    if (cmd_id == 0u) return;
    BOOL pushed = NO;
    pthread_mutex_lock(&g_bd_menu_mu);
    if (g_bd_menu_q_len < BD_MENU_QUEUE_CAP) {
        uint32_t slot = (g_bd_menu_q_head + g_bd_menu_q_len) % BD_MENU_QUEUE_CAP;
        g_bd_menu_q[slot] = cmd_id;
        g_bd_menu_q_len++;
        pushed = YES;
    }
    pthread_mutex_unlock(&g_bd_menu_mu);
    if (pushed) bd_menu_post_wake();
}

static BOOL bd_has_nul_unichar(NSString *s) {
    if (!s) return YES;
    NSUInteger len = s.length;
    for (NSUInteger i = 0; i < len; i++) {
        if ([s characterAtIndex:i] == 0) return YES;
    }
    return NO;
}

static BOOL bd_is_stripped_display_char(unichar ch) {
    if (ch < 0x20u || ch == 0x7Fu) return YES;
    if (ch >= 0x80u && ch <= 0x9Fu) return YES;
    if (ch == 0x061Cu || ch == 0x200Eu || ch == 0x200Fu || ch == 0xFEFFu) return YES;
    if (ch == 0x2028u || ch == 0x2029u) return YES;
    if (ch >= 0x202Au && ch <= 0x202Eu) return YES;
    if (ch >= 0x2066u && ch <= 0x2069u) return YES;
    return NO;
}

static NSString *bd_sanitize_display_text(NSString *raw) {
    if (!raw || raw.length == 0) return @"";
    NSUInteger len = raw.length;
    NSMutableString *out = [NSMutableString stringWithCapacity:len];
    for (NSUInteger i = 0; i < len; i++) {
        unichar ch = [raw characterAtIndex:i];
        if (!bd_is_stripped_display_char(ch)) {
            [out appendFormat:@"%C", ch];
        }
    }
    return out;
}

static BOOL bd_json_prescan(const uint8_t *s, size_t n) {
    if (!s || n == 0u || n > BD_MENU_MAX_JSON_BYTES) return NO;
    BOOL in_str = NO;
    BOOL esc = NO;
    uint32_t depth = 0u;
    for (size_t i = 0u; i < n; i++) {
        uint8_t c = s[i];
        if (c == 0u) return NO;
        if (in_str) {
            if (esc) {
                esc = NO;
            } else if (c == '\\') {
                esc = YES;
            } else if (c == '"') {
                in_str = NO;
            }
            continue;
        }
        if (c == '"') {
            in_str = YES;
        } else if (c == '{' || c == '[') {
            depth++;
            if (depth > BD_MENU_MAX_JSON_DEPTH) return NO;
        } else if (c == '}' || c == ']') {
            if (depth == 0u) return NO;
            depth--;
        }
    }
    return !in_str && !esc && depth == 0u;
}

static BOOL bd_is_json_bool(id obj, BOOL *val_out) {
    if (![obj isKindOfClass:[NSNumber class]]) return NO;
    if (CFGetTypeID((__bridge CFTypeRef)obj) != CFBooleanGetTypeID()) return NO;
    if (val_out) *val_out = [(NSNumber *)obj boolValue];
    return YES;
}

static BOOL bd_is_json_u32(id obj, uint32_t *val_out) {
    if (![obj isKindOfClass:[NSNumber class]]) return NO;
    if (CFGetTypeID((__bridge CFTypeRef)obj) == CFBooleanGetTypeID()) return NO;
    NSNumber *num = (NSNumber *)obj;
    const char *ty = num.objCType;
    if (!ty) return NO;
    if (ty[0] == 'f' || ty[0] == 'd') {
        double dv = num.doubleValue;
        if (!isfinite(dv) || dv < 0.0 || dv > (double)UINT32_MAX || floor(dv) != dv) return NO;
        if (val_out) *val_out = (uint32_t)dv;
        return YES;
    }
    if (ty[0] == 'Q' || ty[0] == 'L' || ty[0] == 'I' || ty[0] == 'S' || ty[0] == 'C') {
        unsigned long long uv = num.unsignedLongLongValue;
        if (uv > (unsigned long long)UINT32_MAX) return NO;
        if (val_out) *val_out = (uint32_t)uv;
        return YES;
    }
    long long sv = num.longLongValue;
    if (sv < 0 || sv > (long long)UINT32_MAX) return NO;
    if (val_out) *val_out = (uint32_t)sv;
    return YES;
}

static BOOL bd_parse_role(NSString *s, BdMenuRole *role_out) {
    if (!s || s.length == 0) { *role_out = BD_ROLE_NONE; return YES; }
    if ([s isEqualToString:@"undo"])       { *role_out = BD_ROLE_UNDO; return YES; }
    if ([s isEqualToString:@"redo"])       { *role_out = BD_ROLE_REDO; return YES; }
    if ([s isEqualToString:@"cut"])        { *role_out = BD_ROLE_CUT; return YES; }
    if ([s isEqualToString:@"copy"])       { *role_out = BD_ROLE_COPY; return YES; }
    if ([s isEqualToString:@"paste"])      { *role_out = BD_ROLE_PASTE; return YES; }
    if ([s isEqualToString:@"select_all"]) { *role_out = BD_ROLE_SELECT_ALL; return YES; }
    if ([s isEqualToString:@"minimize"])   { *role_out = BD_ROLE_MINIMIZE; return YES; }
    if ([s isEqualToString:@"zoom"])       { *role_out = BD_ROLE_ZOOM; return YES; }
    if ([s isEqualToString:@"close"])      { *role_out = BD_ROLE_CLOSE; return YES; }
    if ([s isEqualToString:@"fullscreen"]) { *role_out = BD_ROLE_FULLSCREEN; return YES; }
    return NO;
}

static BdMenuRole bd_infer_edit_role_from_label(NSString *label) {
    if ([label caseInsensitiveCompare:@"Undo"] == NSOrderedSame) return BD_ROLE_UNDO;
    if ([label caseInsensitiveCompare:@"Redo"] == NSOrderedSame) return BD_ROLE_REDO;
    if ([label caseInsensitiveCompare:@"Cut"] == NSOrderedSame) return BD_ROLE_CUT;
    if ([label caseInsensitiveCompare:@"Copy"] == NSOrderedSame) return BD_ROLE_COPY;
    if ([label caseInsensitiveCompare:@"Paste"] == NSOrderedSame) return BD_ROLE_PASTE;
    if ([label caseInsensitiveCompare:@"Select All"] == NSOrderedSame) return BD_ROLE_SELECT_ALL;
    return BD_ROLE_NONE;
}

static SEL bd_edit_sel_for_role(BdMenuRole role, uint32_t *bit_out) {
    uint32_t bit = 0u;
    SEL sel = NULL;
    switch (role) {
    case BD_ROLE_UNDO:       sel = @selector(undo:);      bit = BD_EDIT_BIT_UNDO; break;
    case BD_ROLE_REDO:       sel = @selector(redo:);      bit = BD_EDIT_BIT_REDO; break;
    case BD_ROLE_CUT:        sel = @selector(cut:);       bit = BD_EDIT_BIT_CUT; break;
    case BD_ROLE_COPY:       sel = @selector(copy:);      bit = BD_EDIT_BIT_COPY; break;
    case BD_ROLE_PASTE:      sel = @selector(paste:);     bit = BD_EDIT_BIT_PASTE; break;
    case BD_ROLE_SELECT_ALL: sel = @selector(selectAll:); bit = BD_EDIT_BIT_SELECT_ALL; break;
    default: break;
    }
    if (bit_out) *bit_out = bit;
    return sel;
}

static NSString *bd_unichar_str(unichar ch) {
    return [NSString stringWithCharacters:&ch length:1];
}

static NSString *bd_key_code_to_equiv(NSString *code, BOOL shifted) {
    if (!code || code.length == 0) return @"";
    if (code.length == 4 && [code hasPrefix:@"Key"]) {
        unichar ch = [code characterAtIndex:3];
        if (ch >= 'A' && ch <= 'Z') return bd_unichar_str((unichar)(ch + 32u));
        if (ch >= 'a' && ch <= 'z') return bd_unichar_str(ch);
        return @"";
    }
    if (code.length == 6 && [code hasPrefix:@"Digit"]) {
        unichar ch = [code characterAtIndex:5];
        if (ch >= '0' && ch <= '9') return bd_unichar_str(ch);
        return @"";
    }
    if ((code.length == 2 || code.length == 3) && [code characterAtIndex:0] == 'F') {
        unichar d0 = [code characterAtIndex:1];
        int fn = 0;
        if (code.length == 2 && d0 >= '1' && d0 <= '9') {
            fn = (int)(d0 - '0');
        } else if (code.length == 3 && d0 == '1') {
            unichar d1 = [code characterAtIndex:2];
            if (d1 >= '0' && d1 <= '2') fn = 10 + (int)(d1 - '0');
        }
        if (fn >= 1 && fn <= 12) return bd_unichar_str((unichar)(NSF1FunctionKey + (unichar)(fn - 1)));
    }
    if ([code isEqualToString:@"Equal"] || [code isEqualToString:@"NumpadAdd"]) return @"+";
    if ([code isEqualToString:@"Minus"] || [code isEqualToString:@"NumpadSubtract"]) return @"-";
    if ([code isEqualToString:@"Backslash"]) return @"\\";
    if ([code isEqualToString:@"Slash"]) return shifted ? @"?" : @"/";
    if ([code isEqualToString:@"Quote"]) return @"'";
    if ([code isEqualToString:@"BracketLeft"]) return @"[";
    if ([code isEqualToString:@"BracketRight"]) return @"]";
    if ([code isEqualToString:@"Comma"]) return @",";
    if ([code isEqualToString:@"Period"]) return @".";
    if ([code isEqualToString:@"Semicolon"]) return @";";
    if ([code isEqualToString:@"Backquote"]) return @"`";
    if ([code isEqualToString:@"Backspace"]) return bd_unichar_str(NSBackspaceCharacter);
    if ([code isEqualToString:@"Delete"]) return bd_unichar_str(NSDeleteFunctionKey);
    if ([code isEqualToString:@"Enter"]) return bd_unichar_str(NSCarriageReturnCharacter);
    if ([code isEqualToString:@"Escape"]) return bd_unichar_str(0x001Bu);
    if ([code isEqualToString:@"Tab"]) return bd_unichar_str(NSTabCharacter);
    if ([code isEqualToString:@"Space"]) return @" ";
    if ([code isEqualToString:@"ArrowUp"]) return bd_unichar_str(NSUpArrowFunctionKey);
    if ([code isEqualToString:@"ArrowDown"]) return bd_unichar_str(NSDownArrowFunctionKey);
    if ([code isEqualToString:@"ArrowLeft"]) return bd_unichar_str(NSLeftArrowFunctionKey);
    if ([code isEqualToString:@"ArrowRight"]) return bd_unichar_str(NSRightArrowFunctionKey);
    if ([code isEqualToString:@"Home"]) return bd_unichar_str(NSHomeFunctionKey);
    if ([code isEqualToString:@"End"]) return bd_unichar_str(NSEndFunctionKey);
    if ([code isEqualToString:@"PageUp"]) return bd_unichar_str(NSPageUpFunctionKey);
    if ([code isEqualToString:@"PageDown"]) return bd_unichar_str(NSPageDownFunctionKey);
    if (code.length == 1) {
        unichar ch = [code characterAtIndex:0];
        if (ch >= 'A' && ch <= 'Z') return bd_unichar_str((unichar)(ch + 32u));
        if (ch >= 0x21u && ch <= 0x7Eu) return bd_unichar_str(ch);
    }
    return @"";
}

static void bd_parse_chord(NSString *chord, NSString * __autoreleasing *key_out, NSEventModifierFlags *mask_out) {
    *key_out = @"";
    *mask_out = 0;
    if (!chord || chord.length == 0) return;
    NSEventModifierFlags mask = 0;
    NSString *code = nil;
    NSArray<NSString *> *parts = [chord componentsSeparatedByString:@"+"];
    for (NSString *part in parts) {
        if (part.length == 0) return;
        if ([part isEqualToString:@"Mod"] || [part isEqualToString:@"Cmd"] ||
            [part isEqualToString:@"Command"] || [part isEqualToString:@"Meta"]) {
            mask |= NSEventModifierFlagCommand;
        } else if ([part isEqualToString:@"Ctrl"] || [part isEqualToString:@"Control"]) {
            mask |= NSEventModifierFlagControl;
        } else if ([part isEqualToString:@"Alt"] || [part isEqualToString:@"Opt"] ||
                   [part isEqualToString:@"Option"]) {
            mask |= NSEventModifierFlagOption;
        } else if ([part isEqualToString:@"Shift"]) {
            mask |= NSEventModifierFlagShift;
        } else if (!code) {
            code = part;
        } else {
            return;
        }
    }
    if (!code) return;
    NSString *eq = bd_key_code_to_equiv(code, (mask & NSEventModifierFlagShift) != 0);
    if (eq.length == 0) return;
    *key_out = eq;
    *mask_out = mask;
}

static BOOL bd_validate_label(id obj, BOOL allow_empty) {
    if (![obj isKindOfClass:[NSString class]]) return NO;
    NSString *s = (NSString *)obj;
    if (bd_has_nul_unichar(s)) return NO;
    NSUInteger blen = [s lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
    if ((!allow_empty && blen == 0u) || blen > BD_MENU_MAX_LABEL_BYTES) return NO;
    return YES;
}

static BOOL bd_validate_items(NSArray *items, uint32_t depth, uint32_t *node_count) {
    if (![items isKindOfClass:[NSArray class]]) return NO;
    if (depth > BD_MENU_MAX_DEPTH) return NO;
    for (id entry in items) {
        if (*node_count >= BD_MENU_MAX_NODES) return NO;
        (*node_count)++;
        if (![entry isKindOfClass:[NSDictionary class]]) return NO;
        NSDictionary *dict = (NSDictionary *)entry;

        id sep_obj = dict[@"sep"];
        BOOL is_sep = NO;
        if (sep_obj && sep_obj != [NSNull null]) {
            if (!bd_is_json_bool(sep_obj, &is_sep)) return NO;
        }
        if (is_sep) continue;

        if (!bd_validate_label(dict[@"label"], NO)) return NO;

        id id_obj = dict[@"id"];
        if (id_obj && id_obj != [NSNull null] && !bd_is_json_u32(id_obj, NULL)) return NO;

        id key_obj = dict[@"key"];
        if (key_obj && key_obj != [NSNull null]) {
            if (![key_obj isKindOfClass:[NSString class]]) return NO;
            NSString *ks = (NSString *)key_obj;
            if (bd_has_nul_unichar(ks)) return NO;
            if ([ks lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > BD_MENU_MAX_KEY_BYTES) return NO;
        }

        const char *bool_keys[3] = { "enabled", "checked", "mixed" };
        for (int bi = 0; bi < 3; bi++) {
            NSString *bk = [NSString stringWithUTF8String:bool_keys[bi]];
            id bv = dict[bk];
            if (bv && bv != [NSNull null] && !bd_is_json_bool(bv, NULL)) return NO;
        }

        id role_obj = dict[@"role"];
        if (role_obj && role_obj != [NSNull null]) {
            if (![role_obj isKindOfClass:[NSString class]]) return NO;
            BdMenuRole parsed_role = BD_ROLE_NONE;
            if (!bd_parse_role((NSString *)role_obj, &parsed_role)) return NO;
        }

        id sub_obj = dict[@"items"];
        if (sub_obj && sub_obj != [NSNull null]) {
            if (![sub_obj isKindOfClass:[NSArray class]]) return NO;
            if (!bd_validate_items((NSArray *)sub_obj, depth + 1u, node_count)) return NO;
        }
    }
    return YES;
}

static BOOL bd_parse_and_validate_menu_json(NSData *raw, NSArray * __autoreleasing *menus_out, BOOL *claim_cmd_m_out) {
    if (!raw || !bd_json_prescan((const uint8_t *)raw.bytes, raw.length)) return NO;
    // Enforce strict UTF-8 before invoking NSJSONSerialization (which also accepts UTF-16/32).
    NSString *check_utf8 = [[NSString alloc] initWithBytes:raw.bytes length:raw.length encoding:NSUTF8StringEncoding];
    if (!check_utf8) return NO;

    NSError *err = nil;
    id root = [NSJSONSerialization JSONObjectWithData:raw options:0 error:&err];
    if (!root || err) return NO;

    NSArray *top = nil;
    BOOL claim_cmd_m = NO;
    if ([root isKindOfClass:[NSArray class]]) {
        top = (NSArray *)root;
    } else if ([root isKindOfClass:[NSDictionary class]]) {
        NSDictionary *rd = (NSDictionary *)root;
        id m = rd[@"menus"];
        if (![m isKindOfClass:[NSArray class]]) return NO;
        top = (NSArray *)m;
        id cm = rd[@"claim_cmd_m"];
        if (cm && cm != [NSNull null] && !bd_is_json_bool(cm, &claim_cmd_m)) return NO;
    } else {
        return NO;
    }

    if (top.count > BD_MENU_MAX_TOP_MENUS) return NO;
    uint32_t node_count = 0u;
    for (id entry in top) {
        if (node_count >= BD_MENU_MAX_NODES) return NO;
        node_count++;
        if (![entry isKindOfClass:[NSDictionary class]]) return NO;
        NSDictionary *td = (NSDictionary *)entry;
        if (!bd_validate_label(td[@"label"], NO)) return NO;
        id sub = td[@"items"];
        if (![sub isKindOfClass:[NSArray class]]) return NO;
        if (!bd_validate_items((NSArray *)sub, 1u, &node_count)) return NO;
    }

    *menus_out = top;
    *claim_cmd_m_out = claim_cmd_m;
    return YES;
}

static BOOL bd_native_responder_owns_edit(SEL sel) {
    NSWindow *kw = NSApp ? NSApp.keyWindow : nil;
    if (!kw) return NO;
    NSResponder *fr = kw.firstResponder;
    if (!fr) return NO;
    // pkg/ui's canvas/UI view is UiMetalView; when it owns focus, Blood's
    // handle_key owns all Edit chords so NSMenu must never swallow them.
    // Covers NSOpenPanel and NSSavePanel (including out-of-process remote view responders).
    if ([kw isKindOfClass:[NSSavePanel class]]) return YES;
    Class metal_cls = NSClassFromString(@"UiMetalView");
    if (metal_cls && [fr isKindOfClass:metal_cls]) return NO;
    // shell_mac.m wraps UiMetalView in a plain root NSView; when the window itself
    // is first responder (no focused native text widget), keep Edit chords in Blood.
    if (fr == kw) return NO;
    if ([fr isKindOfClass:[NSText class]] || [fr isKindOfClass:[NSTextField class]]) return YES;
    if (sel && [fr respondsToSelector:sel]) return YES;
    return NO;
}

static BOOL bd_validate_responder_action(id target, NSMenuItem *item) {
    if (!target || !item) return NO;
    if ([target respondsToSelector:@selector(validateMenuItem:)]) {
        return [(id<NSMenuItemValidation>)target validateMenuItem:item];
    }
    if ([target respondsToSelector:@selector(validateUserInterfaceItem:)]) {
        return [(id<NSUserInterfaceValidations>)target validateUserInterfaceItem:item];
    }
    return YES;
}

static BOOL bd_event_matches_item(NSEvent *ev, NSMenuItem *item) {
    if (!ev || !item || ev.type != NSEventTypeKeyDown) return NO;
    NSString *eq = item.keyEquivalent;
    if (!eq || eq.length == 0) return NO;
    const NSEventModifierFlags kModMask =
        NSEventModifierFlagCommand | NSEventModifierFlagShift |
        NSEventModifierFlagOption | NSEventModifierFlagControl;
    NSEventModifierFlags want_mods = item.keyEquivalentModifierMask & kModMask;
    unichar eq_ch = [eq characterAtIndex:0];
    if (eq.length == 1 && eq_ch >= 'A' && eq_ch <= 'Z') {
        want_mods |= NSEventModifierFlagShift;
    }
    NSEventModifierFlags got_mods = ev.modifierFlags & kModMask;
    if (got_mods != want_mods) return NO;

    NSString *want_lo = eq.lowercaseString;
    NSString *ign = ev.charactersIgnoringModifiers;
    if (ign.length > 0 && [ign.lowercaseString isEqualToString:want_lo]) return YES;
    if (@available(macOS 10.15, *)) {
        NSString *base = [ev charactersByApplyingModifiers:0];
        if (base.length > 0 && [base.lowercaseString isEqualToString:want_lo]) return YES;
    }
    return NO;
}

@interface BdMenuItem : NSMenuItem
@property (nonatomic, assign) uint32_t cmdId;
@property (nonatomic, assign) BOOL bdEnabled;
@property (nonatomic, assign) SEL editSel;
@end

@implementation BdMenuItem
@end

@interface BdMenuTarget : NSObject <NSMenuItemValidation>
- (void)onMenuItem:(id)sender;
- (void)undo:(id)sender;
- (void)redo:(id)sender;
- (void)cut:(id)sender;
- (void)copy:(id)sender;
- (void)paste:(id)sender;
- (void)selectAll:(id)sender;
@end

static BdMenuTarget *g_bd_menu_target = nil;

@implementation BdMenuTarget

- (void)dispatchEditSelector:(SEL)sel sender:(id)sender {
    BdMenuItem *bi = [sender isKindOfClass:[BdMenuItem class]] ? (BdMenuItem *)sender : nil;
    if (bd_native_responder_owns_edit(sel)) {
        id target = [NSApp targetForAction:sel to:nil from:sender];
        if (target && target != self) {
            [NSApp sendAction:sel to:nil from:sender];
            return;
        }
    }
    if (bi && bi.cmdId != 0u) {
        bd_menu_enqueue(bi.cmdId);
        return;
    }
    id target = [NSApp targetForAction:sel to:nil from:sender];
    if (target && target != self) {
        [NSApp sendAction:sel to:nil from:sender];
    }
}

- (void)onMenuItem:(id)sender {
    if (![sender isKindOfClass:[BdMenuItem class]]) return;
    BdMenuItem *bi = (BdMenuItem *)sender;
    if (bi.editSel != NULL) {
        [self dispatchEditSelector:bi.editSel sender:bi];
        return;
    }
    if (bi.cmdId != 0u) bd_menu_enqueue(bi.cmdId);
}

- (void)undo:(id)sender      { [self dispatchEditSelector:@selector(undo:) sender:sender]; }
- (void)redo:(id)sender      { [self dispatchEditSelector:@selector(redo:) sender:sender]; }
- (void)cut:(id)sender       { [self dispatchEditSelector:@selector(cut:) sender:sender]; }
- (void)copy:(id)sender      { [self dispatchEditSelector:@selector(copy:) sender:sender]; }
- (void)paste:(id)sender     { [self dispatchEditSelector:@selector(paste:) sender:sender]; }
- (void)selectAll:(id)sender { [self dispatchEditSelector:@selector(selectAll:) sender:sender]; }

- (BOOL)validateMenuItem:(NSMenuItem *)menuItem {
    if (![menuItem isKindOfClass:[BdMenuItem class]]) return menuItem.isEnabled;
    BdMenuItem *bi = (BdMenuItem *)menuItem;
    if (bi.editSel != NULL) {
        if (bd_native_responder_owns_edit(bi.editSel)) {
            id target = [NSApp targetForAction:bi.editSel to:nil from:bi];
            return (target && target != self) ? bd_validate_responder_action(target, bi) : NO;
        }
        if (bi.cmdId != 0u) return bi.bdEnabled;
        id target = [NSApp targetForAction:bi.editSel to:nil from:bi];
        return (target && target != self) ? bd_validate_responder_action(target, bi) : NO;
    }
    return bi.bdEnabled && bi.cmdId != 0u;
}

@end

// NSMenu subclass whose key equivalents are rendered by AppKit for display only.
// Never forwards to [super performKeyEquivalent:], so pkg/ui's
// menu_bar_perform_key cannot swallow editor chords (including Cmd+M in Photo
// mode). Only standard responder-chain Edit actions (when a native text field
// or save/open panel is focused) and preserved system Window/Fullscreen actions
// may trigger from here.
@interface BdDisplayMenu : NSMenu
@property (nonatomic, assign) BOOL allowsResponderEditKeys;
@property (nonatomic, assign) BOOL allowsSystemWindowKeys;
@property (nonatomic, assign) BOOL allowsSystemFullscreenKey;
@end

@implementation BdDisplayMenu

- (BOOL)performKeyEquivalent:(NSEvent *)ev {
    if (!ev || ev.type != NSEventTypeKeyDown || !NSApp) return NO;
    if (!self.allowsResponderEditKeys && !self.allowsSystemWindowKeys && !self.allowsSystemFullscreenKey) {
        return NO;
    }
    for (NSMenuItem *item in self.itemArray) {
        if (item.isSeparatorItem || item.isHidden || item.hasSubmenu) continue;
        if (self.allowsResponderEditKeys && [item isKindOfClass:[BdMenuItem class]]) {
            BdMenuItem *bi = (BdMenuItem *)item;
            if (bi.editSel != NULL && bd_native_responder_owns_edit(bi.editSel) &&
                bd_event_matches_item(ev, bi)) {
                id target = [NSApp targetForAction:bi.editSel to:nil from:bi];
                if (target && target != g_bd_menu_target && bd_validate_responder_action(target, bi)) {
                    return [NSApp sendAction:bi.editSel to:nil from:bi];
                }
            }
            continue;
        }
        if (item.target != nil || item.action == NULL) continue;
        SEL act = item.action;
        BOOL is_win = self.allowsSystemWindowKeys &&
            (act == @selector(performClose:) || act == @selector(performMiniaturize:) ||
             act == @selector(performZoom:));
        BOOL is_fs = self.allowsSystemFullscreenKey && act == @selector(toggleFullScreen:);
        if ((is_win || is_fs) && bd_event_matches_item(ev, item)) {
            id target = [NSApp targetForAction:act to:nil from:item];
            if (target && bd_validate_responder_action(target, item)) {
                return [NSApp sendAction:act to:nil from:item];
            }
        }
    }
    return NO;
}

@end

static void bd_detach_item(NSMenuItem *item) {
    if (!item) return;
    NSMenu *owner = item.menu;
    if (owner) [owner removeItem:item];
}

static NSMenuItem *bd_find_action_item(NSMenu *menu, SEL act) {
    if (!menu) return nil;
    for (NSMenuItem *it in menu.itemArray) {
        if (it.target == nil && it.action == act) return it;
    }
    return nil;
}

static void bd_snapshot_native_menus(NSMenu *bar) {
    if (g_bd_menu_snapshotted) return;
    g_bd_menu_snapshotted = YES;
    if (bar && bar.numberOfItems > 0) {
        g_bd_orig_app_item = [bar itemAtIndex:0];
    }
    NSMenu *win = NSApp.windowsMenu;
    if (!win && bar) {
        for (NSMenuItem *top in bar.itemArray) {
            if (top.submenu && bd_find_action_item(top.submenu, @selector(performClose:))) {
                win = top.submenu;
                break;
            }
        }
    }
    g_bd_orig_min_item = bd_find_action_item(win, @selector(performMiniaturize:));
    g_bd_orig_zoom_item = bd_find_action_item(win, @selector(performZoom:));
    g_bd_orig_close_item = bd_find_action_item(win, @selector(performClose:));
    if (!g_bd_orig_min_item) {
        g_bd_orig_min_item = [[NSMenuItem alloc] initWithTitle:@"Minimize"
                                                        action:@selector(performMiniaturize:)
                                                 keyEquivalent:@"m"];
    }
    if (!g_bd_orig_zoom_item) {
        g_bd_orig_zoom_item = [[NSMenuItem alloc] initWithTitle:@"Zoom"
                                                         action:@selector(performZoom:)
                                                  keyEquivalent:@""];
    }
    if (!g_bd_orig_close_item) {
        g_bd_orig_close_item = [[NSMenuItem alloc] initWithTitle:@"Close"
                                                          action:@selector(performClose:)
                                                   keyEquivalent:@"w"];
    }
}

typedef struct {
    uint32_t edit_mask;
    BOOL saw_cmd_m;
    BOOL saw_ctrl_cmd_f;
    BOOL placed_min;
    BOOL placed_zoom;
    BOOL placed_close;
} BdBuildCtx;

static BdMenuItem *bd_make_std_edit_item(const BdStdEditSpec *spec) {
    NSString *title = [NSString stringWithUTF8String:spec->label];
    NSString *eq = [NSString stringWithUTF8String:spec->key];
    BdMenuItem *it = [[BdMenuItem alloc] initWithTitle:title action:spec->sel keyEquivalent:eq];
    it.keyEquivalentModifierMask = spec->mask;
    it.target = g_bd_menu_target;
    it.cmdId = 0u;
    it.bdEnabled = YES;
    it.editSel = spec->sel;
    return it;
}

static void bd_populate_menu(BdDisplayMenu *menu, NSArray *items, BOOL is_top_edit,
                             BOOL is_top_window, BOOL is_top_level, BdBuildCtx *ctx) {
    menu.autoenablesItems = YES;
    for (NSDictionary *dict in items) {
        BOOL is_sep = NO;
        id sep_obj = dict[@"sep"];
        if (sep_obj && sep_obj != [NSNull null]) (void)bd_is_json_bool(sep_obj, &is_sep);
        if (is_sep) {
            [menu addItem:[NSMenuItem separatorItem]];
            continue;
        }

        NSString *label = bd_sanitize_display_text((NSString *)dict[@"label"]);
        if (label.length == 0) continue;

        BOOL enabled = YES;
        id en_obj = dict[@"enabled"];
        if (en_obj && en_obj != [NSNull null]) (void)bd_is_json_bool(en_obj, &enabled);

        id sub_obj = dict[@"items"];
        if ([sub_obj isKindOfClass:[NSArray class]]) {
            BdDisplayMenu *sub = [[BdDisplayMenu alloc] initWithTitle:label];
            bd_populate_menu(sub, (NSArray *)sub_obj, NO, NO, NO, ctx);
            NSMenuItem *holder = [[NSMenuItem alloc] initWithTitle:label action:NULL keyEquivalent:@""];
            holder.enabled = enabled;
            holder.submenu = sub;
            [menu addItem:holder];
            continue;
        }

        uint32_t cmd_id = 0u;
        id id_obj = dict[@"id"];
        if (id_obj && id_obj != [NSNull null]) (void)bd_is_json_u32(id_obj, &cmd_id);

        BOOL checked = NO;
        id chk_obj = dict[@"checked"];
        if (chk_obj && chk_obj != [NSNull null]) (void)bd_is_json_bool(chk_obj, &checked);

        BOOL mixed = NO;
        id mix_obj = dict[@"mixed"];
        if (mix_obj && mix_obj != [NSNull null]) (void)bd_is_json_bool(mix_obj, &mixed);

        BdMenuRole role = BD_ROLE_NONE;
        id role_obj = dict[@"role"];
        if ([role_obj isKindOfClass:[NSString class]]) {
            (void)bd_parse_role((NSString *)role_obj, &role);
        }
        if (role == BD_ROLE_NONE && is_top_edit) {
            role = bd_infer_edit_role_from_label(label);
        }

        if (is_top_window && role == BD_ROLE_MINIMIZE && !ctx->placed_min) {
            bd_detach_item(g_bd_orig_min_item);
            g_bd_orig_min_item.title = label;
            [menu addItem:g_bd_orig_min_item];
            ctx->placed_min = YES;
            continue;
        }
        if (is_top_window && role == BD_ROLE_ZOOM && !ctx->placed_zoom) {
            bd_detach_item(g_bd_orig_zoom_item);
            g_bd_orig_zoom_item.title = label;
            [menu addItem:g_bd_orig_zoom_item];
            ctx->placed_zoom = YES;
            continue;
        }
        if (is_top_window && role == BD_ROLE_CLOSE && !ctx->placed_close) {
            // Preserve pkg/ui's g_close_menu_item instance (and its tabbed title/key sync).
            bd_detach_item(g_bd_orig_close_item);
            [menu addItem:g_bd_orig_close_item];
            ctx->placed_close = YES;
            continue;
        }

        NSString *key_eq = @"";
        NSEventModifierFlags key_mask = 0;
        id key_obj = dict[@"key"];
        if ([key_obj isKindOfClass:[NSString class]]) {
            bd_parse_chord((NSString *)key_obj, &key_eq, &key_mask);
        }

        if (role == BD_ROLE_FULLSCREEN && cmd_id == 0u) {
            NSString *fs_eq = key_eq.length > 0 ? key_eq : @"f";
            NSEventModifierFlags fs_mask = key_eq.length > 0
                ? key_mask
                : (NSEventModifierFlagCommand | NSEventModifierFlagControl);
            NSMenuItem *fs = [[NSMenuItem alloc] initWithTitle:label
                                                        action:@selector(toggleFullScreen:)
                                                 keyEquivalent:fs_eq];
            fs.keyEquivalentModifierMask = fs_mask;
            fs.target = nil;
            [menu addItem:fs];
            if (is_top_level) menu.allowsSystemFullscreenKey = YES;
            continue;
        }

        if ([key_eq isEqualToString:@"m"] && key_mask == NSEventModifierFlagCommand) {
            ctx->saw_cmd_m = YES;
        }
        if ([key_eq isEqualToString:@"f"] &&
            key_mask == (NSEventModifierFlagCommand | NSEventModifierFlagControl)) {
            ctx->saw_ctrl_cmd_f = YES;
        }

        uint32_t edit_bit = 0u;
        SEL edit_sel = bd_edit_sel_for_role(role, &edit_bit);
        SEL act = edit_sel ? edit_sel : @selector(onMenuItem:);
        BdMenuItem *it = [[BdMenuItem alloc] initWithTitle:label action:act keyEquivalent:key_eq];
        it.keyEquivalentModifierMask = key_mask;
        it.target = g_bd_menu_target;
        it.cmdId = cmd_id;
        it.bdEnabled = enabled;
        it.editSel = edit_sel;
        it.enabled = edit_sel ? (cmd_id != 0u ? enabled : YES) : (enabled && cmd_id != 0u);
        it.state = checked ? NSControlStateValueOn
                           : (mixed ? NSControlStateValueMixed : NSControlStateValueOff);
        if (edit_sel && is_top_level) {
            menu.allowsResponderEditKeys = YES;
            ctx->edit_mask |= edit_bit;
        }
        [menu addItem:it];
    }
}

static BOOL bd_install_menu_on_main(NSArray *top_menus, BOOL claim_cmd_m, NSData *raw, uint64_t gen) {
    pthread_mutex_lock(&g_bd_menu_mu);
    BOOL stale = (gen != g_bd_menu_gen);
    pthread_mutex_unlock(&g_bd_menu_mu);
    if (stale) return NO;
    if (!NSApp) return NO;

    NSMenu *bar = NSApp.mainMenu;
    if (!bar) {
        bar = [[NSMenu alloc] init];
        [NSApp setMainMenu:bar];
    }
    if (g_bd_menu_last_json && [g_bd_menu_last_json isEqualToData:raw]) {
        return YES;
    }

    if (!g_bd_menu_target) g_bd_menu_target = [[BdMenuTarget alloc] init];
    bd_snapshot_native_menus(bar);

    BdBuildCtx ctx;
    memset(&ctx, 0, sizeof(ctx));

    NSMutableArray<NSMenuItem *> *built_tops = [NSMutableArray arrayWithCapacity:top_menus.count + 2u];
    NSMutableArray<BdDisplayMenu *> *fs_menus = [NSMutableArray array];
    BdDisplayMenu *edit_menu = nil;
    BdDisplayMenu *win_menu = nil;
    BdDisplayMenu *help_menu = nil;
    NSInteger file_idx = -1;
    NSInteger help_idx = -1;

    for (NSDictionary *td in top_menus) {
        NSString *title = bd_sanitize_display_text((NSString *)td[@"label"]);
        if (title.length == 0) continue;
        NSArray *items = (NSArray *)td[@"items"];
        BOOL is_edit = (!edit_menu && [title caseInsensitiveCompare:@"Edit"] == NSOrderedSame);
        BOOL is_win = (!win_menu && [title caseInsensitiveCompare:@"Window"] == NSOrderedSame);
        BOOL is_help = (!help_menu && [title caseInsensitiveCompare:@"Help"] == NSOrderedSame);
        BOOL is_file = (file_idx < 0 && [title caseInsensitiveCompare:@"File"] == NSOrderedSame);

        BdDisplayMenu *sub = [[BdDisplayMenu alloc] initWithTitle:title];
        bd_populate_menu(sub, items, is_edit, is_win, YES, &ctx);
        if (is_edit) {
            edit_menu = sub;
            edit_menu.allowsResponderEditKeys = YES;
        }
        if (is_win) {
            win_menu = sub;
            win_menu.allowsSystemWindowKeys = YES;
        }
        if (is_help) {
            help_menu = sub;
            help_idx = (NSInteger)built_tops.count;
        }
        if (is_file) {
            file_idx = (NSInteger)built_tops.count;
        }
        if (sub.allowsSystemFullscreenKey) {
            [fs_menus addObject:sub];
        }

        NSMenuItem *top_item = [[NSMenuItem alloc] initWithTitle:title action:NULL keyEquivalent:@""];
        top_item.submenu = sub;
        [built_tops addObject:top_item];
    }

    // Ensure all 6 standard Edit items stay reachable for native text fields
    // (such as NSSavePanel/NSOpenPanel and hosted NSTextField/NSTextView).
    const BdStdEditSpec std_edits[6] = {
        { BD_EDIT_BIT_UNDO,       BD_ROLE_UNDO,       "Undo",       "z", NSEventModifierFlagCommand, @selector(undo:) },
        { BD_EDIT_BIT_REDO,       BD_ROLE_REDO,       "Redo",       "z", NSEventModifierFlagCommand | NSEventModifierFlagShift, @selector(redo:) },
        { BD_EDIT_BIT_CUT,        BD_ROLE_CUT,        "Cut",        "x", NSEventModifierFlagCommand, @selector(cut:) },
        { BD_EDIT_BIT_COPY,       BD_ROLE_COPY,       "Copy",       "c", NSEventModifierFlagCommand, @selector(copy:) },
        { BD_EDIT_BIT_PASTE,      BD_ROLE_PASTE,      "Paste",      "v", NSEventModifierFlagCommand, @selector(paste:) },
        { BD_EDIT_BIT_SELECT_ALL, BD_ROLE_SELECT_ALL, "Select All", "a", NSEventModifierFlagCommand, @selector(selectAll:) },
    };
    const uint32_t all_edit_bits =
        BD_EDIT_BIT_UNDO | BD_EDIT_BIT_REDO | BD_EDIT_BIT_CUT |
        BD_EDIT_BIT_COPY | BD_EDIT_BIT_PASTE | BD_EDIT_BIT_SELECT_ALL;
    if ((ctx.edit_mask & all_edit_bits) != all_edit_bits) {
        if (!edit_menu) {
            edit_menu = [[BdDisplayMenu alloc] initWithTitle:@"Edit"];
            edit_menu.autoenablesItems = YES;
            edit_menu.allowsResponderEditKeys = YES;
            NSMenuItem *edit_top = [[NSMenuItem alloc] initWithTitle:@"Edit" action:NULL keyEquivalent:@""];
            edit_top.submenu = edit_menu;
            NSUInteger ins = (file_idx >= 0) ? (NSUInteger)(file_idx + 1) : 0u;
            if (ins > built_tops.count) ins = built_tops.count;
            [built_tops insertObject:edit_top atIndex:ins];
            if (help_idx >= 0 && (NSInteger)ins <= help_idx) help_idx++;
        }
        NSInteger ins_at = 0;
        BOOL had_existing = (edit_menu.numberOfItems > 0);
        BOOL added_undo_group = NO;
        BOOL added_clip_sep = NO;
        for (int i = 0; i < 6; i++) {
            if ((ctx.edit_mask & std_edits[i].bit) != 0u) continue;
            if (i >= 2 && added_undo_group && !added_clip_sep) {
                [edit_menu insertItem:[NSMenuItem separatorItem] atIndex:ins_at++];
                added_clip_sep = YES;
            }
            [edit_menu insertItem:bd_make_std_edit_item(&std_edits[i]) atIndex:ins_at++];
            if (i < 2) added_undo_group = YES;
        }
        if (had_existing && ins_at > 0) {
            [edit_menu insertItem:[NSMenuItem separatorItem] atIndex:ins_at];
        }
    }

    // Preserve system Window items (and pkg/ui's g_close_menu_item instance).
    if (!win_menu) {
        win_menu = [[BdDisplayMenu alloc] initWithTitle:@"Window"];
        win_menu.autoenablesItems = YES;
        win_menu.allowsSystemWindowKeys = YES;
        NSMenuItem *win_top = [[NSMenuItem alloc] initWithTitle:@"Window" action:NULL keyEquivalent:@""];
        win_top.submenu = win_menu;
        NSUInteger ins = (help_idx >= 0) ? (NSUInteger)help_idx : built_tops.count;
        [built_tops insertObject:win_top atIndex:ins];
    }
    BOOL drop_min_key = claim_cmd_m || ctx.saw_cmd_m;
    g_bd_orig_min_item.keyEquivalent = drop_min_key ? @"" : @"m";
    g_bd_orig_min_item.keyEquivalentModifierMask = drop_min_key ? 0 : NSEventModifierFlagCommand;
    {
        NSInteger ins_at = 0;
        BOOL had_existing = (win_menu.numberOfItems > 0);
        if (!ctx.placed_min) {
            bd_detach_item(g_bd_orig_min_item);
            g_bd_orig_min_item.title = @"Minimize";
            [win_menu insertItem:g_bd_orig_min_item atIndex:ins_at++];
        }
        if (!ctx.placed_zoom) {
            bd_detach_item(g_bd_orig_zoom_item);
            g_bd_orig_zoom_item.title = @"Zoom";
            [win_menu insertItem:g_bd_orig_zoom_item atIndex:ins_at++];
        }
        if (!ctx.placed_close) {
            bd_detach_item(g_bd_orig_close_item);
            [win_menu insertItem:g_bd_orig_close_item atIndex:ins_at++];
        }
        if (had_existing && ins_at > 0) {
            [win_menu insertItem:[NSMenuItem separatorItem] atIndex:ins_at];
        }
    }

    if (ctx.saw_ctrl_cmd_f) {
        for (BdDisplayMenu *fm in fs_menus) fm.allowsSystemFullscreenKey = NO;
    }

    // Keep the native App menu (Hide / Hide Others / Show All / Quit) at index 0.
    NSInteger keep = (g_bd_orig_app_item && bar.numberOfItems > 0 && [bar itemAtIndex:0] == g_bd_orig_app_item) ? 1 : 0;
    while (bar.numberOfItems > keep) {
        [bar removeItemAtIndex:bar.numberOfItems - 1];
    }
    if (keep == 0 && g_bd_orig_app_item) {
        bd_detach_item(g_bd_orig_app_item);
        [bar addItem:g_bd_orig_app_item];
    }
    for (NSMenuItem *top_item in built_tops) {
        [bar addItem:top_item];
    }
    [NSApp setWindowsMenu:win_menu];
    if (help_menu) [NSApp setHelpMenu:help_menu];
    else if (NSApp.helpMenu) [NSApp setHelpMenu:nil];
    g_bd_menu_last_json = [raw copy];
    return YES;
}

uint32_t bd_os_menu_set(const uint8_t *json, size_t n) {
    @autoreleasepool {
        if (!bd_json_prescan(json, n)) return 0u;
        // Copy caller-borrowed bytes immediately; never retain caller memory past this call.
        NSData *raw = [NSData dataWithBytes:json length:n];
        NSArray *top_menus = nil;
        BOOL claim_cmd_m = NO;
        if (!bd_parse_and_validate_menu_json(raw, &top_menus, &claim_cmd_m)) return 0u;

        if ([NSThread isMainThread]) {
            if (!NSApp) return 0u;
            pthread_mutex_lock(&g_bd_menu_mu);
            uint64_t gen = ++g_bd_menu_gen;
            pthread_mutex_unlock(&g_bd_menu_mu);
            return bd_install_menu_on_main(top_menus, claim_cmd_m, raw, gen) ? 1u : 0u;
        }

        if (!NSApp) return 0u;
        pthread_mutex_lock(&g_bd_menu_mu);
        uint64_t gen = ++g_bd_menu_gen;
        pthread_mutex_unlock(&g_bd_menu_mu);
        dispatch_async(dispatch_get_main_queue(), ^{
            @autoreleasepool {
                (void)bd_install_menu_on_main(top_menus, claim_cmd_m, raw, gen);
            }
        });
        return 1u;
    }
}

uint32_t bd_os_menu_next(void) {
    uint32_t cmd_id = 0u;
    pthread_mutex_lock(&g_bd_menu_mu);
    if (g_bd_menu_q_len > 0u) {
        cmd_id = g_bd_menu_q[g_bd_menu_q_head];
        g_bd_menu_q_head = (g_bd_menu_q_head + 1u) % BD_MENU_QUEUE_CAP;
        g_bd_menu_q_len--;
    }
    pthread_mutex_unlock(&g_bd_menu_mu);
    return cmd_id;
}

int32_t bd_os_confirm_handoff(const uint8_t *name, size_t n) {
    @autoreleasepool {
        if (!name || n == 0u || n > BD_HANDOFF_MAX_NAME_BYTES) return -1;
        if (memchr(name, 0, n) != NULL || memchr(name, '/', n) != NULL || memchr(name, '\\', n) != NULL) {
            return -1;
        }
        if (![NSThread isMainThread] || !NSApp) return -1;
        NSString *raw = [[NSString alloc] initWithBytes:name length:n encoding:NSUTF8StringEncoding];
        if (!raw || bd_has_nul_unichar(raw)) return -1;
        NSString *safe = bd_sanitize_display_text(raw);
        if (safe.length == 0 || [safe isEqualToString:@"."] || [safe isEqualToString:@".."]) return -1;

        NSAlert *alert = [[NSAlert alloc] init];
        alert.alertStyle = NSAlertStyleInformational;
        alert.messageText = [NSString stringWithFormat:@"Open %@ from Downloads?", safe];
        alert.informativeText = @"This file matched a link from your browser.";
        // Require an explicit click on Open (no default Return key equivalent) so a
        // held Return key from the browser cannot accept the prompt by accident.
        NSButton *open_btn = [alert addButtonWithTitle:@"Open"];
        open_btn.keyEquivalent = @"";
        NSButton *cancel_btn = [alert addButtonWithTitle:@"Cancel"];
        cancel_btn.keyEquivalent = @"\033";
        NSModalResponse resp = [alert runModal];
        return resp == NSAlertFirstButtonReturn ? 1 : 0;
    }
}

// ── Host-owned native secure password field (PDF unlock; B-M55) ──────────────

@interface BdSecretFieldDelegate : NSObject <NSTextFieldDelegate>
@property (nonatomic, assign) BOOL submitted;
@property (nonatomic, assign) BOOL cancelled;
@end

@implementation BdSecretFieldDelegate
- (BOOL)control:(NSControl *)control textView:(NSTextView *)textView doCommandBySelector:(SEL)commandSelector {
    (void)control;
    (void)textView;
    if (commandSelector == @selector(insertNewline:)) {
        self.submitted = YES;
        return YES;
    }
    if (commandSelector == @selector(cancelOperation:)) {
        self.cancelled = YES;
        return YES;
    }
    return NO;
}
@end

static NSTextField *g_bd_sec_field = nil;
static BdSecretFieldDelegate *g_bd_sec_del = nil;
static uint32_t g_bd_sec_req = 0u;
static BOOL g_bd_sec_reveal = NO;

static void bd_sec_clear_and_remove(void) {
    if (g_bd_sec_field) {
        g_bd_sec_field.stringValue = @"";
        g_bd_sec_field.delegate = nil;
        [g_bd_sec_field removeFromSuperview];
        g_bd_sec_field = nil;
    }
    g_bd_sec_del = nil;
    g_bd_sec_req = 0u;
    g_bd_sec_reveal = NO;
}

static NSTextField *bd_sec_make_field(NSRect frame, BOOL reveal, BOOL dark, BOOL disabled, BdSecretFieldDelegate *del) {
    NSTextField *tf = reveal ? [[NSTextField alloc] initWithFrame:frame]
                             : [[NSSecureTextField alloc] initWithFrame:frame];
    tf.bordered = NO;
    tf.bezeled = NO;
    tf.drawsBackground = YES;
    tf.focusRingType = NSFocusRingTypeNone;
    tf.font = [NSFont systemFontOfSize:13.0];
    tf.placeholderString = @"Enter password";
    tf.backgroundColor = dark ? [NSColor colorWithSRGBRed:0.14 green:0.14 blue:0.16 alpha:1.0]
                              : [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:1.0];
    tf.textColor = dark ? [NSColor colorWithSRGBRed:0.95 green:0.95 blue:0.96 alpha:1.0]
                        : [NSColor colorWithSRGBRed:0.10 green:0.10 blue:0.12 alpha:1.0];
    tf.enabled = !disabled;
    tf.editable = !disabled;
    tf.selectable = !disabled;
    tf.usesSingleLineMode = YES;
    tf.lineBreakMode = NSLineBreakByTruncatingHead;
    tf.delegate = del;
    if ([tf.cell isKindOfClass:[NSTextFieldCell class]]) {
        ((NSTextFieldCell *)tf.cell).scrollable = YES;
    }
    return tf;
}

uint32_t bd_os_secret_sync(uint64_t ui_host, uint32_t req_id, float x, float y, float w, float h, uint32_t flags) {
    @autoreleasepool {
        if (![NSThread isMainThread]) return 0u;
        if (ui_host == 0u || req_id == 0u) {
            bd_sec_clear_and_remove();
            return 1u;
        }
        NSWindow *win = (__bridge NSWindow *)blood_mac_nswindow(ui_host);
        NSView *cv = win ? win.contentView : nil;
        if (!win || !cv) return 0u;
        if (!isfinite(x) || !isfinite(y) || !isfinite(w) || !isfinite(h) || w < 8.0f || h < 8.0f) {
            return 1u;
        }
        BOOL reveal = (flags & 1u) != 0u;
        BOOL disabled = (flags & 2u) != 0u;
        BOOL dark = (flags & 4u) != 0u;
        CGFloat pad_x = 6.0;
        CGFloat fh = fmin((CGFloat)h - 4.0, 22.0);
        CGFloat fy_top = (CGFloat)y + ((CGFloat)h - fh) * 0.5;
        CGFloat fy = cv.isFlipped ? fy_top : (cv.bounds.size.height - fy_top - fh);
        NSRect frame = NSMakeRect((CGFloat)x + pad_x, fy, fmax(8.0, (CGFloat)w - pad_x * 2.0), fh);

        if (g_bd_sec_req != req_id || !g_bd_sec_field) {
            bd_sec_clear_and_remove();
            g_bd_sec_del = [[BdSecretFieldDelegate alloc] init];
            g_bd_sec_field = bd_sec_make_field(frame, reveal, dark, disabled, g_bd_sec_del);
            g_bd_sec_req = req_id;
            g_bd_sec_reveal = reveal;
            [cv addSubview:g_bd_sec_field];
            if (!disabled) [win makeFirstResponder:g_bd_sec_field];
        } else if (g_bd_sec_reveal != reveal) {
            NSString *cur = [g_bd_sec_field.stringValue copy] ?: @"";
            g_bd_sec_field.stringValue = @"";
            g_bd_sec_field.delegate = nil;
            [g_bd_sec_field removeFromSuperview];
            g_bd_sec_field = bd_sec_make_field(frame, reveal, dark, disabled, g_bd_sec_del);
            g_bd_sec_field.stringValue = cur;
            g_bd_sec_reveal = reveal;
            [cv addSubview:g_bd_sec_field];
            if (!disabled) [win makeFirstResponder:g_bd_sec_field];
        } else {
            if (!NSEqualRects(g_bd_sec_field.frame, frame)) g_bd_sec_field.frame = frame;
            if (g_bd_sec_field.superview != cv) [cv addSubview:g_bd_sec_field];
            g_bd_sec_field.enabled = !disabled;
            g_bd_sec_field.editable = !disabled;
            g_bd_sec_field.backgroundColor = dark ? [NSColor colorWithSRGBRed:0.14 green:0.14 blue:0.16 alpha:1.0]
                                                  : [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:1.0];
            g_bd_sec_field.textColor = dark ? [NSColor colorWithSRGBRed:0.95 green:0.95 blue:0.96 alpha:1.0]
                                            : [NSColor colorWithSRGBRed:0.10 green:0.10 blue:0.12 alpha:1.0];
        }

        uint32_t out = 1u;
        if (g_bd_sec_field.stringValue.length > 0) out |= 2u;
        if (g_bd_sec_del && g_bd_sec_del.submitted) {
            g_bd_sec_del.submitted = NO;
            out |= 4u;
        }
        if (g_bd_sec_del && g_bd_sec_del.cancelled) {
            g_bd_sec_del.cancelled = NO;
            out |= 8u;
        }
        return out;
    }
}

int32_t bd_os_secret_take(uint32_t req_id, uint8_t *out, size_t cap) {
    @autoreleasepool {
        if (![NSThread isMainThread] || req_id == 0u || g_bd_sec_req != req_id || !g_bd_sec_field) {
            return -1;
        }
        NSString *s = g_bd_sec_field.stringValue ?: @"";
        NSUInteger max_len = [s lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
        if (max_len > cap || !out) {
            g_bd_sec_field.stringValue = @"";
            return -2;
        }
        NSUInteger used = 0;
        if (s.length > 0) {
            BOOL ok = [s getBytes:out maxLength:cap usedLength:&used encoding:NSUTF8StringEncoding
                          options:0 range:NSMakeRange(0, s.length) remainingRange:NULL];
            if (!ok) {
                volatile uint8_t *vp = (volatile uint8_t *)out;
                for (size_t zi = 0; zi < cap; zi++) vp[zi] = 0;
                g_bd_sec_field.stringValue = @"";
                return -1;
            }
        }
        g_bd_sec_field.stringValue = @"";
        return (int32_t)used;
    }
}
