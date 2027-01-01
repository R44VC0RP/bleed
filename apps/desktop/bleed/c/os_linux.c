// GTK 3 is optional. Resolve the native dialog and clipboard API at runtime
// so an offscreen renderer needs neither a display nor a desktop toolkit.
#if defined(__linux__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include "os_abi.h"
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/statvfs.h>
#include <unistd.h>

typedef struct List { char *path; struct List *next; } List;
typedef struct { char *name; unsigned flags, info; } Target;
typedef void (*Get)(void *, void *, unsigned, void *);
typedef void (*Clear)(void *, void *);

static int (*gtk_init_check)(int *, char ***);
static void *(*gtk_file_chooser_native_new)(const char *, void *, int, const char *, const char *);
static void (*gtk_file_chooser_set_current_name)(void *, const char *);
static void (*gtk_file_chooser_set_do_overwrite_confirmation)(void *, int);
static void (*gtk_file_chooser_set_select_multiple)(void *, int);
static List *(*gtk_file_chooser_get_filenames)(void *);
static void *(*gtk_file_filter_new)(void);
static void (*gtk_file_filter_set_name)(void *, const char *);
static void (*gtk_file_filter_add_pattern)(void *, const char *);
static void (*gtk_file_chooser_add_filter)(void *, void *);
static void (*gtk_native_dialog_show)(void *);
static void (*gtk_native_dialog_destroy)(void *);
static void *(*gdk_atom_intern)(const char *, int);
static void *(*gtk_clipboard_get)(void *);
static int (*gtk_clipboard_set_with_data)(void *, const Target *, unsigned, Get, Clear, void *);
static void *(*gtk_clipboard_wait_for_contents)(void *, void *);
static void (*gtk_selection_data_set)(void *, void *, int, const uint8_t *, int);
static const uint8_t *(*gtk_selection_data_get_data)(const void *);
static int (*gtk_selection_data_get_length)(const void *);
static void (*gtk_selection_data_free)(void *);
static unsigned long (*g_signal_connect_data)(void *, const char *, void (*)(void *, int, void *), void *, void *, int);
static int (*g_main_context_iteration)(void *, int);
static int (*g_app_info_launch_default_for_uri)(const char *, void *, void *);
static void (*g_slist_free_1)(List *);
static void (*g_free)(void *);
static void (*g_object_unref)(void *);

static int ready, attempted;
static int init(void) {
    if (attempted) return ready;
    attempted = 1;
    void *lib = dlopen("libgtk-3.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!lib) return 0;
#define LOAD(name) if (!(name = dlsym(lib, #name))) return 0
    LOAD(gtk_init_check);
    LOAD(gtk_file_chooser_native_new);
    LOAD(gtk_file_chooser_set_current_name);
    LOAD(gtk_file_chooser_set_do_overwrite_confirmation);
    LOAD(gtk_file_chooser_set_select_multiple);
    LOAD(gtk_file_chooser_get_filenames);
    LOAD(gtk_file_filter_new);
    LOAD(gtk_file_filter_set_name);
    LOAD(gtk_file_filter_add_pattern);
    LOAD(gtk_file_chooser_add_filter);
    LOAD(gtk_native_dialog_show);
    LOAD(gtk_native_dialog_destroy);
    LOAD(gdk_atom_intern);
    LOAD(gtk_clipboard_get);
    LOAD(gtk_clipboard_set_with_data);
    LOAD(gtk_clipboard_wait_for_contents);
    LOAD(gtk_selection_data_set);
    LOAD(gtk_selection_data_get_data);
    LOAD(gtk_selection_data_get_length);
    LOAD(gtk_selection_data_free);
    LOAD(g_signal_connect_data);
    LOAD(g_main_context_iteration);
    LOAD(g_app_info_launch_default_for_uri);
    LOAD(g_slist_free_1);
    LOAD(g_free);
    LOAD(g_object_unref);
#undef LOAD
    ready = gtk_init_check(NULL, NULL);
    return ready;
}

void bd_os_pump(void) {
    if (ready) for (int i = 0; i < 16 && g_main_context_iteration(NULL, 0); ++i) {}
}

static char *string_copy(const uint8_t *s, size_t n) {
    if (!n || n > 16384 || memchr(s, 0, n)) return NULL;
    char *b = malloc(n + 1);
    if (b) { memcpy(b, s, n); b[n] = 0; }
    return b;
}
uint32_t bd_os_open_url(const uint8_t *s, size_t n) {
    char *url = string_copy(s, n);
    int ok = url && init() && g_app_info_launch_default_for_uri(url, NULL, NULL);
    free(url);
    return ok;
}

static void *panel;
static List *paths;
static void response(void *dlg, int result, void *user) {
    (void)user;
    if (result == -3) paths = gtk_file_chooser_get_filenames(dlg);
    gtk_native_dialog_destroy(dlg);
    g_object_unref(dlg);
    panel = NULL;
}

uint32_t bd_os_dialog(uint32_t kind, uint32_t multiple, const uint8_t *name, size_t n, const uint8_t *accept, size_t a) {
    if (!init() || panel || paths) return 0;
    int action = kind == 1 ? 2 : kind == 2 ? 1 : 0;
    panel = gtk_file_chooser_native_new(NULL, NULL, action, NULL, NULL);
    if (!panel) return 0;
    if (kind == 2) {
        char *leaf = string_copy(name, n);
        if (leaf) { gtk_file_chooser_set_current_name(panel, leaf); free(leaf); }
        gtk_file_chooser_set_do_overwrite_confirmation(panel, 1);
    } else if (!kind) {
        gtk_file_chooser_set_select_multiple(panel, multiple != 0);
        char *patterns = string_copy(accept, a);
        if (patterns) {
            void *filter = gtk_file_filter_new();
            gtk_file_filter_set_name(filter, "Supported files");
            char *next;
            for (char *p = patterns; p; p = next) {
                next = strchr(p, ';');
                if (next) *next++ = 0;
                gtk_file_filter_add_pattern(filter, p);
            }
            gtk_file_chooser_add_filter(panel, filter);
            free(patterns);
        }
    }
    g_signal_connect_data(panel, "response", response, NULL, NULL, 0);
    gtk_native_dialog_show(panel);
    return 1;
}

int32_t bd_os_next_path(uint8_t *out, size_t cap) {
    if (panel) return -1;
    while (paths) {
        List *p = paths;
        paths = p->next;
        size_t n = strlen(p->path);
        if (n <= cap) memcpy(out, p->path, n);
        g_free(p->path);
        g_slist_free_1(p);
        if (n && n <= cap) return (int32_t)n;
    }
    return 0;
}

extern uint64_t blood_linux_clipboard_write_rich(
    uint64_t host,
    const uint8_t *text, uint64_t tlen,
    const uint8_t *html, uint64_t hlen,
    const uint8_t *svg, uint64_t slen,
    const uint8_t *png, uint64_t plen);
extern uint64_t blood_linux_clipboard_read_kind(uint64_t host, uint32_t kind, uint8_t *out, uint64_t cap);

static uint64_t g_ui_host = 0;

void bd_os_set_ui_host(uint64_t ui_host) {
    g_ui_host = ui_host;
}

static char *types[] = {"UTF8_STRING", "text/html", "image/svg+xml", "image/png", "text/plain;charset=utf-8", "text/plain"};
typedef struct { uint8_t *bytes[4]; int lengths[4]; } Data;
static void *clipboard(void) { return gtk_clipboard_get(gdk_atom_intern("CLIPBOARD", 0)); }
static void provide(void *clip, void *sel, unsigned k, void *ptr) {
    (void)clip;
    Data *d = ptr;
    if (k >= 6) return;
    unsigned i = k >= 4 ? 0 : k;
    gtk_selection_data_set(sel, gdk_atom_intern(types[k], 0), 8, d->bytes[i], d->lengths[i]);
}
static void clear(void *clip, void *ptr) {
    (void)clip;
    Data *d = ptr;
    for (int i = 0; i < 4; i++) free(d->bytes[i]);
    free(d);
}
uint32_t bd_os_clip_write(const uint8_t *text, size_t t, const uint8_t *html, size_t h,
                          const uint8_t *svg, size_t s, const uint8_t *png, size_t p) {
    if (g_ui_host != 0) {
        return blood_linux_clipboard_write_rich(g_ui_host, text, (uint64_t)t, html, (uint64_t)h,
                                               svg, (uint64_t)s, png, (uint64_t)p) != 0uLL ? 1u : 0u;
    }
    if (!init()) return 0;
    Data *d = calloc(1, sizeof *d);
    if (!d) return 0;
    Target targets[6];
    unsigned count = 0;
    const uint8_t *src[] = {text, html, svg, png};
    size_t sizes[] = {t, h, s, p};
    for (unsigned i = 0; i < 4; i++) {
        if (!sizes[i] || sizes[i] > INT_MAX || !(d->bytes[i] = malloc(sizes[i]))) continue;
        memcpy(d->bytes[i], src[i], sizes[i]);
        d->lengths[i] = (int)sizes[i];
        targets[count++] = (Target){types[i], 0, i};
        if (i == 0) {
            targets[count++] = (Target){types[4], 0, 4};
            targets[count++] = (Target){types[5], 0, 5};
        }
    }
    if (count && gtk_clipboard_set_with_data(clipboard(), targets, count, provide, clear, d)) {
        bd_os_pump();
        return 1;
    }
    clear(NULL, d);
    return 0;
}
uint32_t bd_os_clip_read(uint32_t kind, uint8_t *out, size_t cap) {
    if (kind > 3) return 0;
    if (g_ui_host != 0) {
        uint64_t n = blood_linux_clipboard_read_kind(g_ui_host, kind, out, (uint64_t)cap);
        return n <= UINT32_MAX ? (uint32_t)n : 0u;
    }
    if (!init()) return 0;
    void *sel = gtk_clipboard_wait_for_contents(clipboard(), gdk_atom_intern(types[kind], 0));
    if (!sel && !kind) sel = gtk_clipboard_wait_for_contents(clipboard(), gdk_atom_intern(types[4], 0));
    if (!sel && !kind) sel = gtk_clipboard_wait_for_contents(clipboard(), gdk_atom_intern(types[5], 0));
    if (!sel) return 0;
    int n = gtk_selection_data_get_length(sel);
    if (n > 0 && (size_t)n <= cap) memcpy(out, gtk_selection_data_get_data(sel), n);
    gtk_selection_data_free(sel);
    return n > 0 ? (uint32_t)n : 0;
}

uint32_t bd_os_titlebar_poll(uint64_t ui_host, float *out, size_t cap) {
    (void)ui_host; (void)out; (void)cap;
    return 0;
}

void bd_os_titlebar_action(uint64_t ui_host) { (void)ui_host; }

int32_t bd_os_next_open_path(uint8_t *out, size_t cap) { (void)out; (void)cap; return 0; }

uint32_t bd_os_menu_set(const uint8_t *json, size_t n) { (void)json; (void)n; return 0u; }

uint32_t bd_os_menu_next(void) { return 0u; }

int32_t bd_os_confirm_handoff(const uint8_t *name, size_t n) { (void)name; (void)n; return -1; }

static uint64_t mul_sat_u64(uint64_t a, uint64_t b) {
    if (a == 0u || b == 0u) return 0u;
    if (a > UINT64_MAX / b) return UINT64_MAX;
    return a * b;
}

static uint64_t add_sat_u64(uint64_t a, uint64_t b) {
    return a > UINT64_MAX - b ? UINT64_MAX : a + b;
}

static int parse_proc_kib(const char *line, const char *key, size_t klen, uint64_t *out_bytes) {
    if (strncmp(line, key, klen) != 0) return 0;
    const char *p = line + klen;
    while (*p == ' ' || *p == '\t') p++;
    if (*p < '0' || *p > '9') return 0;
    errno = 0;
    char *end = NULL;
    unsigned long long kib = strtoull(p, &end, 10);
    if (end == p || errno == ERANGE) return 0;
    *out_bytes = mul_sat_u64((uint64_t)kib, 1024uLL);
    return 1;
}

uint32_t bd_os_mem_info(uint64_t *total_out, uint64_t *avail_out, uint64_t *rss_out) {
    if (total_out) *total_out = 0u;
    if (avail_out) *avail_out = 0u;
    if (rss_out) *rss_out = 0u;

    uint64_t total = 0u, avail = 0u, mem_free = 0u, buffers = 0u, cached = 0u;
    int have_total = 0, have_avail = 0, have_free = 0;
    FILE *fp = fopen("/proc/meminfo", "r");
    if (fp) {
        char line[256];
        while (fgets(line, (int)sizeof(line), fp)) {
            if (!have_total && parse_proc_kib(line, "MemTotal:", 9u, &total)) {
                have_total = 1;
            } else if (!have_avail && parse_proc_kib(line, "MemAvailable:", 13u, &avail)) {
                have_avail = 1;
            } else if (!have_free && parse_proc_kib(line, "MemFree:", 8u, &mem_free)) {
                have_free = 1;
            } else if (parse_proc_kib(line, "Buffers:", 8u, &buffers)) {
                /* captured */
            } else if (parse_proc_kib(line, "Cached:", 7u, &cached)) {
                /* captured */
            }
            if (have_total && have_avail) break;
        }
        fclose(fp);
    }
    if (!have_avail && have_free) {
        avail = add_sat_u64(mem_free, add_sat_u64(buffers, cached));
        have_avail = 1;
    }
    if (!have_total || !have_avail) {
        long page_sz = sysconf(_SC_PAGESIZE);
        if (page_sz > 0) {
#ifdef _SC_PHYS_PAGES
            if (!have_total) {
                long pages = sysconf(_SC_PHYS_PAGES);
                if (pages > 0) {
                    total = mul_sat_u64((uint64_t)pages, (uint64_t)page_sz);
                    have_total = 1;
                }
            }
#endif
#ifdef _SC_AVPHYS_PAGES
            if (!have_avail) {
                long apages = sysconf(_SC_AVPHYS_PAGES);
                if (apages > 0) {
                    avail = mul_sat_u64((uint64_t)apages, (uint64_t)page_sz);
                    have_avail = 1;
                }
            }
#endif
        }
    }
    if (!have_total || total == 0u) return 0u;
    if (avail > total) avail = total;

    uint64_t rss = 0u;
    FILE *sfp = fopen("/proc/self/status", "r");
    if (sfp) {
        char line[256];
        while (fgets(line, (int)sizeof(line), sfp)) {
            if (parse_proc_kib(line, "VmRSS:", 6u, &rss)) break;
        }
        fclose(sfp);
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

// pkg/ui/linux exposes no native X11 Window or Wayland wl_surface handle, and
// Wayland forbids embedding or positioning a foreign GTK widget inside another
// surface. Returning 0 selects HostServices's host-owned fallback buffer, which
// captures EV_TEXT/EV_COMMIT/EV_KEY directly in the shared password field
// without entering editor App state, Msg, undo, logs, or the document, and
// wipes bytes with volatile_zero on take, cancel, and shutdown.
uint32_t bd_os_secret_sync(uint64_t ui_host, uint32_t req_id, float x, float y, float w, float h, uint32_t flags) {
    (void)ui_host; (void)req_id; (void)x; (void)y; (void)w; (void)h; (void)flags;
    return 0u;
}

int32_t bd_os_secret_take(uint32_t req_id, uint8_t *out, size_t cap) {
    (void)req_id; (void)out; (void)cap;
    return -1;
}
