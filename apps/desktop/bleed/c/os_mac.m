#import <Cocoa/Cocoa.h>
#include <math.h>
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
