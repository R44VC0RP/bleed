// Windows helpers for Dawn: registers Bleed.exe's directory ahead of System32
// in additionalRuntimeSearchPaths (so bundled dxcompiler.dll wins while
// d3dcompiler_47.dll and vulkan-1.dll resolve from System32) and validates the
// local dxcompiler.dll + dxil.dll pair via IDxcVersionInfo before enabling DXC.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d3d12.h>
#include <dxgi1_6.h>
#include <unknwn.h>

#include <dawn/native/D3DBackend.h>
#include <dawn/native/DawnNative.h>
#include <webgpu/webgpu.h>

#include <cstdint>
#include <cstdio>
#include <string>
#include <string_view>

namespace {

// Standard DXC COM identifiers from dxcapi.h (kept inline to avoid SDK drift).
constexpr GUID kClsidDxcCompiler = {
    0x73e22d93, 0xe6ce, 0x47f3, { 0xb5, 0xbf, 0xf0, 0x66, 0x4f, 0x39, 0xc1, 0xb0 }
};
constexpr GUID kClsidDxcValidator = {
    0x8ca3e215, 0xf728, 0x4cf3, { 0x8c, 0xdd, 0x88, 0xaf, 0x91, 0x75, 0x87, 0xa1 }
};
constexpr GUID kIidUnknown = {
    0x00000000, 0x0000, 0x0000, { 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 }
};
constexpr GUID kIidDxcVersionInfo = {
    0xb04f5b50, 0x2059, 0x4f12, { 0xa8, 0xff, 0xa1, 0xe0, 0xcd, 0xe1, 0xcc, 0x7e }
};

struct BdDxcVersionInfo : public IUnknown {
    virtual HRESULT STDMETHODCALLTYPE GetVersion(UINT32 *major, UINT32 *minor) = 0;
    virtual HRESULT STDMETHODCALLTYPE GetFlags(UINT32 *flags) = 0;
};

using DxcCreateInstanceFn = HRESULT(WINAPI *)(REFCLSID, REFIID, LPVOID *);

// Pinned Dawn v20261208.191541 (without Agility SDK) queries up to SM 6.9,
// which requires DXC/DXIL 1.9+. (Bundled v1.10.2611 is 1.10 and covers SM 6.10.)
constexpr UINT32 kMinDxcMajor = 1u;
constexpr UINT32 kMinDxcMinor = 9u;

constexpr uint64_t ver_key(UINT32 major, UINT32 minor) {
    return (static_cast<uint64_t>(major) << 32) | static_cast<uint64_t>(minor);
}

bool get_exe_dir_w(std::wstring *out) {
    DWORD cap = MAX_PATH;
    while (cap <= 32768u) {
        std::wstring buf(cap, L'\0');
        DWORD n = GetModuleFileNameW(nullptr, buf.data(), cap);
        if (n == 0) return false;
        if (n < cap) {
            while (n > 0 && buf[n - 1] != L'\\' && buf[n - 1] != L'/') n--;
            if (n == 0) return false;
            buf.resize(n);
            *out = std::move(buf);
            return true;
        }
        cap *= 2u;
    }
    return false;
}

// Dawn's DynamicLib::Open loads runtime DLLs via LoadLibraryExA (active code page).
bool wide_to_acp_exact(const std::wstring &w, std::string *out) {
    if (w.empty()) return false;
    UINT acp = GetACP();
    bool is_utf8 = (acp == CP_UTF8);
    DWORD flags = is_utf8 ? 0u : WC_NO_BEST_FIT_CHARS;
    BOOL used_default = FALSE;
    BOOL *used_ptr = is_utf8 ? nullptr : &used_default;
    int len = WideCharToMultiByte(acp, flags, w.data(), static_cast<int>(w.size()),
                                  nullptr, 0, nullptr, used_ptr);
    if (len <= 0 || used_default) return false;
    std::string s(static_cast<size_t>(len), '\0');
    used_default = FALSE;
    int wrote = WideCharToMultiByte(acp, flags, w.data(), static_cast<int>(w.size()),
                                    s.data(), len, nullptr, used_ptr);
    if (wrote != len || used_default) return false;
    *out = std::move(s);
    return true;
}

bool is_regular_file(const std::wstring &path) {
    DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

bool query_dxc_version(HMODULE mod, const GUID &clsid, UINT32 *major, UINT32 *minor) {
    FARPROC raw = GetProcAddress(mod, "DxcCreateInstance");
    if (!raw) return false;
    auto create = reinterpret_cast<DxcCreateInstanceFn>(reinterpret_cast<void *>(raw));
    void *unk_raw = nullptr;
    if (FAILED(create(clsid, kIidUnknown, &unk_raw)) || !unk_raw) return false;
    auto *unk = static_cast<IUnknown *>(unk_raw);
    void *ver_raw = nullptr;
    HRESULT hr = unk->QueryInterface(kIidDxcVersionInfo, &ver_raw);
    unk->Release();
    if (FAILED(hr) || !ver_raw) return false;
    auto *ver = static_cast<BdDxcVersionInfo *>(ver_raw);
    UINT32 maj = 0, min = 0;
    hr = ver->GetVersion(&maj, &min);
    ver->Release();
    if (FAILED(hr) || maj == 0) return false;
    *major = maj;
    *minor = min;
    return true;
}

}  // namespace

extern "C" int bd_dawn_has_valid_local_dxc_win(void) {
    static int s_cached = -1;
    if (s_cached >= 0) return s_cached;

    std::wstring exe_dir;
    if (!get_exe_dir_w(&exe_dir)) {
        s_cached = 0;
        return 0;
    }
    std::wstring dxc_path = exe_dir + L"dxcompiler.dll";
    std::wstring dxil_path = exe_dir + L"dxil.dll";
    bool has_dxc = is_regular_file(dxc_path);
    bool has_dxil = is_regular_file(dxil_path);
    if (!has_dxc || !has_dxil) {
        if (has_dxc != has_dxil) {
            std::fprintf(stderr, "bleed-dawn: incomplete local DXC pair (dxcompiler.dll=%d, dxil.dll=%d); falling back to FXC\n",
                         has_dxc ? 1 : 0, has_dxil ? 1 : 0);
        }
        s_cached = 0;
        return 0;
    }

    std::string exe_dir_a;
    if (!wide_to_acp_exact(exe_dir, &exe_dir_a)) {
        std::fprintf(stderr, "bleed-dawn: install path is not representable in the active code page; falling back to FXC\n");
        s_cached = 0;
        return 0;
    }

    constexpr DWORD kLoadFlags = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32;
    HMODULE hv = LoadLibraryExW(dxil_path.c_str(), nullptr, kLoadFlags);
    HMODULE hc = hv ? LoadLibraryExW(dxc_path.c_str(), nullptr, kLoadFlags) : nullptr;
    UINT32 cmp_maj = 0, cmp_min = 0, val_maj = 0, val_min = 0;
    bool ok = hv && hc &&
              query_dxc_version(hv, kClsidDxcValidator, &val_maj, &val_min) &&
              query_dxc_version(hc, kClsidDxcCompiler, &cmp_maj, &cmp_min);
    if (!ok) {
        std::fprintf(stderr, "bleed-dawn: failed to query local DXC/DXIL versions; falling back to FXC\n");
    } else if (ver_key(val_maj, val_min) < ver_key(cmp_maj, cmp_min)) {
        std::fprintf(stderr, "bleed-dawn: disabling DXC (dxil.dll validator %u.%u < dxcompiler.dll %u.%u); falling back to FXC\n",
                     val_maj, val_min, cmp_maj, cmp_min);
        ok = false;
    } else if (ver_key(cmp_maj, cmp_min) < ver_key(kMinDxcMajor, kMinDxcMinor)) {
        std::fprintf(stderr, "bleed-dawn: disabling DXC (dxcompiler.dll %u.%u < required %u.%u); falling back to FXC\n",
                     cmp_maj, cmp_min, kMinDxcMajor, kMinDxcMinor);
        ok = false;
    }

    if (!ok) {
        if (hc) FreeLibrary(hc);
        if (hv) FreeLibrary(hv);
        s_cached = 0;
        return 0;
    }
    // Keep both validated modules pinned in-process so Dawn and dxcompiler.dll
    // reuse this exact pair without unloading and reloading them.
    s_cached = 1;
    return 1;
}

extern "C" WGPUInstance bd_dawn_create_instance_win(const WGPUInstanceDescriptor *desc) {
    // Dawn prepends additionalRuntimeSearchPaths ahead of GetExecutableDirectory(),
    // so list the executable directory before System32 to stop a stray System32
    // dxcompiler.dll from shadowing the bundled pair.
    std::string_view paths[2];
    size_t count = 0;

    std::wstring exe_dir_w;
    std::string exe_dir_a;
    if (get_exe_dir_w(&exe_dir_w) && wide_to_acp_exact(exe_dir_w, &exe_dir_a)) {
        paths[count++] = std::string_view(exe_dir_a);
    }

    char sys_dir[MAX_PATH + 2] = {};
    UINT n = GetSystemDirectoryA(sys_dir, MAX_PATH);
    if (n > 0 && n < MAX_PATH) {
        if (sys_dir[n - 1] != '\\') {
            sys_dir[n++] = '\\';
            sys_dir[n] = '\0';
        }
        paths[count++] = std::string_view(sys_dir, n);
    }

    if (count == 0) {
        return wgpuCreateInstance(desc);
    }
    dawn::native::DawnInstanceDescriptor dawn_desc;
    dawn_desc.additionalRuntimeSearchPaths = { paths, count };
    dawn_desc.nextInChain = desc ? reinterpret_cast<wgpu::ChainedStruct *>(
                                       const_cast<WGPUChainedStruct *>(desc->nextInChain))
                                 : nullptr;
    WGPUInstanceDescriptor copy = desc ? *desc : WGPUInstanceDescriptor{};
    copy.nextInChain = reinterpret_cast<WGPUChainedStruct *>(&dawn_desc);
    return wgpuCreateInstance(&copy);
}

static bool env_is_one_win(const char *name) {
    char buf[8];
    DWORD n = GetEnvironmentVariableA(name, buf, static_cast<DWORD>(sizeof(buf)));
    return n == 1u && buf[0] == '1';
}

// Queries ID3D12Device::GetAdapterLuid in C++ to avoid the MSVC hidden-sret
// ABI mismatch in C COBJMACROS for virtual methods returning LUID by value.
extern "C" int bd_dawn_d3d12_luid_win(void *d3d12_dev, uint32_t *out_low, int32_t *out_high) {
    if (!d3d12_dev || !out_low || !out_high) return 0;
    auto *dev = static_cast<ID3D12Device *>(d3d12_dev);
    LUID luid = dev->GetAdapterLuid();
    if (luid.LowPart == 0 && luid.HighPart == 0) return 0;
    *out_low = static_cast<uint32_t>(luid.LowPart);
    *out_high = static_cast<int32_t>(luid.HighPart);
    return 1;
}

// Mirrors pkg/ui/win/d3d12_win.c adapter selection so background Dawn prewarm
// targets the same D3D12 adapter (and skips prewarm when debug layer or WARP
// overrides are requested so EnableDebugLayer runs before D3D12CreateDevice).
extern "C" int bd_dawn_pick_default_luid_win(uint32_t *out_low, int32_t *out_high) {
    if (!out_low || !out_high) return 0;
    if (env_is_one_win("BLOOD_UI_D3D12_DEBUG") ||
        env_is_one_win("BLOOD_UI_FORCE_WARP") ||
        env_is_one_win("BLOOD_UI_PREFER_WARP")) {
        return 0;
    }
    IDXGIFactory6 *factory = nullptr;
    if (FAILED(CreateDXGIFactory2(0u, IID_PPV_ARGS(&factory))) || !factory) return 0;
    int found = 0;
    for (UINT idx = 0u;; idx++) {
        IDXGIAdapter1 *adapter = nullptr;
        HRESULT hr = factory->EnumAdapterByGpuPreference(
            idx, DXGI_GPU_PREFERENCE_MINIMUM_POWER, IID_PPV_ARGS(&adapter));
        if (hr == DXGI_ERROR_NOT_FOUND || FAILED(hr) || !adapter) break;
        DXGI_ADAPTER_DESC1 desc{};
        HRESULT hd = adapter->GetDesc1(&desc);
        adapter->Release();
        bool is_basic = (desc.VendorId == 0x1414u && desc.DeviceId == 0x008cu);
        if (SUCCEEDED(hd) && (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) == 0u && !is_basic) {
            *out_low = static_cast<uint32_t>(desc.AdapterLuid.LowPart);
            *out_high = static_cast<int32_t>(desc.AdapterLuid.HighPart);
            found = 1;
            break;
        }
    }
    factory->Release();
    return found;
}

extern "C" WGPUFuture bd_dawn_request_adapter_luid_win(
    WGPUInstance inst,
    const WGPURequestAdapterOptions *base_opts,
    uint32_t luid_low,
    int32_t luid_high,
    WGPURequestAdapterCallbackInfo cb) {
    dawn::native::d3d::RequestAdapterOptionsLUID lo;
    lo.adapterLUID.LowPart = static_cast<DWORD>(luid_low);
    lo.adapterLUID.HighPart = static_cast<LONG>(luid_high);
    lo.nextInChain = base_opts ? reinterpret_cast<wgpu::ChainedStruct *>(
                                     const_cast<WGPUChainedStruct *>(base_opts->nextInChain))
                               : nullptr;
    WGPURequestAdapterOptions copy = base_opts ? *base_opts : WGPURequestAdapterOptions{};
    copy.nextInChain = reinterpret_cast<WGPUChainedStruct *>(&lo);
    return wgpuInstanceRequestAdapter(inst, &copy, cb);
}
