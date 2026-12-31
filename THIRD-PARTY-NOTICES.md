# Third-Party Notices

Bleed is licensed under the MIT License (`LICENSE`). Bundled and referenced
third-party components carry their own permissive licenses and notices:

- **Web runtime (`pkg/web/`)**: See `pkg/web/LICENSE.blood-web`.
- **Bundled fonts (`web/public/fonts/`)**: See `web/public/fonts/LICENSES.txt`.
- **Bundled icons (`web/public/icons/`)**: See `web/public/icons/LICENSES.txt`.
- **Bundled ICC color profiles (`web/public/profiles/`)**: See
  `web/public/profiles/LICENSES.txt` (OpenICC / basICColor Zlib-licensed CMYK
  profiles with archived 2010 grant and verbatim embedded `cprt` tags, and
  `Compact-ICC-Profiles` `cgats001compat-v2-micro` under CC0-1.0).
- **On-device segmentation model weights (`data/models/`)**: See
  `data/models/LICENSES.txt` in built distributions.
- **DNG specification notice (`pkg/raw/NOTICE`)**: This product includes DNG
  technology under license by Adobe.
- **AgX tone mapper (`pkg/cms/tonemap.blood`)**: Derived from `mrdoob/three.js`
  (`src/renderers/shaders/ShaderChunk/tonemapping_pars_fragment.glsl.js`,
  6th-order polynomial fit and Rec. 2020 inset/outset matrices). MIT License —
  Copyright (c) 2010-2026 three.js authors.
- **ACES Fitted tone mapper (`pkg/cms/tonemap.blood`)**: Derived from
  `TheRealMJP/BakingLab` (`BakingLab/ACES.hlsl`, Stephen Hill RRT+ODT rational
  fit). MIT License — Copyright (c) 2016 MJP.
- **Khronos PBR Neutral tone mapper (`pkg/cms/tonemap.blood`)**: Derived from
  `KhronosGroup/ToneMapping` (`PBR_Neutral/pbrNeutral.glsl`). Apache License 2.0
  — The Khronos Group Inc.

Additional component notices (such as glyph-list, hyphenation, CMap, tone-mapper,
and codec provenance) are appended here as those components are added.
