# `pkg/raw` Clean-Room Provenance & Patent Ledger (C-M1 / C-M2)

This ledger records the factual specification, URL, license, author, status,
and patent-triage note for every RAW container, codec, and sub-format in
`pkg/raw/` (third-party names appear here solely to
name formal specifications, legal notices, and excluded third-party sources).

> **Patent-triage disclaimer:** Notes below are engineering triage only, not
> legal advice. No codec is given an unqualified patent-clearance claim;
> unflagged codecs are recorded as **"no known blocking patent; review pending"**.

## Clean-Room Policy

1. **MIT-compatible sources only.** Every decoded bitstream is implemented
   solely from published standards (TIFF 6.0, BigTIFF, TIFF/EP ISO 12234-2,
   ITU-T T.81 / ISO/IEC 10918-1, ISO/IEC 14496-12, CIPA DC-008 Exif, DNG
   1.7.1.0), Apache-2.0 metadata tag-ID directories (`drewnoakes/metadata-extractor`),
   and uncopyrightable factual wire identifiers (magic bytes, FourCCs, UUIDs,
   and numeric tag IDs).
2. **Excluded copyleft / non-OSI / NC sources (NOT used as implementation
   sources; zero code, Huffman tables, decryption keys, or algorithms copied):**
   LibRaw (LGPL-2.1 / CDDL-1.0), dcraw (custom non-OSI, Foveon restricted),
   RawSpeed and `cameras.xml` (LGPL-2.1 / CC-BY-SA 3.0), rawler / dnglab /
   rawloader (LGPL-2.1), darktable (GPL-3.0), RawTherapee (GPL-3.0), ExifTool
   (GPL / Artistic), Exiv2 (GPL-2.0+), `lclevy/canon_cr3` code (GPL-3.0),
   `lclevy.free.fr/cr2` prose (CC-BY-NC-SA 4.0), and `flashraw` (unproven
   provenance). Secondary summaries derived solely from those projects (e.g.,
   `fileformats.org` ARW block-coding notes citing dcraw/LibRaw, flagged in
   review C-M1) are likewise **not** used to implement proprietary bitstreams.
3. **Honest fallback rule.** Whenever a proprietary sub-codec lacks a verified
   non-copyleft public specification (and no two-person clean-room prose
   specification has been completed), the decoder returns
   `VendorRawResult.PreviewOnly` with a validated embedded preview `ByteRange`
   (when present), an explicit `PreviewOnlyReason`, a `doc.ImportIssue`, and a
   plain-language note. It **never** emits fabricated, black, or garbled pixels.
4. **DNG notice.** See `pkg/raw/NOTICE`: *"This product includes DNG technology
   under license by Adobe."*

## Primary Reference Sources (Verified)

| Ref | Specification / Project | URL | License / Terms | Author / Publisher |
|---|---|---|---|---|
| **S-TIFF6** | TIFF Revision 6.0 (1992-06-03) | https://www.itu.int/itudoc/itu-t/com16/tiff-fx/docs/tiff6.pdf | Public format specification | Steve Carlsen (ed.), Aldus Corporation |
| **S-BIGTIFF** | BigTIFF Format Description (`fdd000328`) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000328.shtml | Public-domain US Gov format description | Library of Congress |
| **S-TIFFEP** | ISO 12234-2:2001 (TIFF/EP) | https://www.iso.org/standard/29377.html | ISO International Standard | ISO/TC 42 |
| **S-T81** | ITU-T Rec. T.81 (09/92) / ISO/IEC 10918-1:1994 (JPEG, Annex H `SOF3`) | https://www.itu.int/rec/T-REC-T.81-199209-I | ITU-T / ISO International Standard | ITU-T / ISO/IEC JTC 1/SC 29 |
| **S-ISOBMFF** | ISO/IEC 14496-12:2026 (ISO Base Media File Format) | https://www.iso.org/standard/85596.html | ISO/IEC International Standard | ISO/IEC JTC 1/SC 29 |
| **S-EXIF** | CIPA DC-008 (Exif 3.0; 2023/2024) | https://www.cipa.jp/e/std/std-sec.html | CIPA public standard | Camera & Imaging Products Association (CIPA) |
| **S-DNG** | Digital Negative (DNG) Specification 1.7.1.0 (Sept 2023) | https://helpx.adobe.com/content/dam/help/en/photoshop/pdf/DNG_Spec_1_7_1_0.pdf | Public specification + DNG patent license (notice in `pkg/raw/NOTICE`) | Adobe Inc. |
| **S-JPEGXS** | ISO/IEC 21122-1:2024 (JPEG XS core coding system; marker ID only, not decoded) | https://www.iso.org/standard/85247.html | ISO/IEC International Standard | ISO/IEC JTC 1/SC 29 |
| **S-LOCRAW** | Camera Raw Formats Group Description (`fdd000241`) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | Public-domain US Gov format description | Library of Congress |
| **S-METAEX** | `drewnoakes/metadata-extractor` (tag IDs, magic bytes & MakerNote header offsets only; no code copied) | https://github.com/drewnoakes/metadata-extractor | Apache-2.0 (`LICENSE`) | Drew Noakes, Kevin Mott, TSGames, and contributors |
| **P-CRX** | US Patent `US9942569B2` (app. 15/138,585, filed 2016-04-26, issued 2018-04-10) | https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/9942569 | Active US utility patent (gate record only; not implemented) | Hiroshi Oto, Masaki Kitago; assignee Canon Kabushiki Kaisha |
| **P-JXSPOOL** | Vectis IP JPEG XS Patent Pool | https://www.jpegxspool.com/ | FRAND patent pool (gate record only; not implemented) | Vectis IP / intoPIX |

## Per-Codec & Sub-Format Ledger

Status values: **decoded** (clean-room sensor decode), **gated-off** (withheld
by patent policy; returns `PreviewOnly`), **preview-only** (deferred pending
non-copyleft spec or two-person clean-room prose spec; returns `PreviewOnly`),
**skipped-meta** (encrypted/proprietary metadata sub-block intentionally not
decoded).

| Format (Module) | Variant / Sub-Format | Status | Clean-Room Source / Basis | URL | License | Author | Patent Notes |
|---|---|---|---|---|---|---|---|
| **DNG** (`dng.blood`, W3.5) | Uncompressed, `SOF3` LJPEG, Deflate (float/u32/aux), 8-bit lossy JPEG | decoded | S-DNG, S-TIFF6, S-BIGTIFF, S-T81 | https://helpx.adobe.com/content/dam/help/en/photoshop/pdf/DNG_Spec_1_7_1_0.pdf | Public spec + DNG patent license | Adobe Inc.; Aldus; ITU-T | Covered by DNG patent license with required notice in `pkg/raw/NOTICE`; review pending |
| **DNG** (`dng.blood`, W3.5) | JPEG XL (`Compression = 52546`) | preview-only (returns `UnsupportedCompression`) | S-DNG (tag value only) | https://helpx.adobe.com/content/dam/help/en/photoshop/pdf/DNG_Spec_1_7_1_0.pdf | Public spec | Adobe Inc. | Deferred; no bundled JXL decoder |
| **Sony ARW / SR2** (`arw.blood`) | Uncompressed 12/14/16-bit (aligned `u16` & TIFF packed, 1/3/4-plane, strip/tile) | decoded | S-TIFF6, S-TIFFEP, S-DNG (unencrypted `0xC61A/C61D/C68D/C628`), S-METAEX (`SonyType1MakernoteDirectory` `0x2001` preview) | https://www.itu.int/itudoc/itu-t/com16/tiff-fx/docs/tiff6.pdf | Public spec / Apache-2.0 (tag ID) | Steve Carlsen (Aldus); ISO/TC 42; Drew Noakes | No known blocking patent; review pending |
| **Sony ARW** (`arw.blood`) | ARW 4.0 lossless (`Compression = 7`, standard `SOF3` LJPEG) | decoded | S-TIFF6, S-T81 (Annex H) | https://www.itu.int/rec/T-REC-T.81-199209-I | ITU-T Standard | ITU-T / ISO/IEC JTC 1/SC 29 | No known blocking patent; review pending |
| **Sony ARW** (`arw.blood`) | ARW 2.0 lossy 8-bit/px 16-pixel block delta (`Compression = 32767`, `0x7010` curve) | preview-only (`NoCleanRoomSpec`) | None non-copyleft (known summaries cite dcraw/LibRaw; deferred per C-M1) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A (requires 2-person clean-room spec) | Not decoded; review pending before any future implementation |
| **Sony ARW** (`arw.blood`) | ARW 1.0 legacy (`SubIFDs` pointing to raw bitstream) & non-`SOF3` ARW 4/6 lossless (`32767`/`32770`/custom) | preview-only (`NoCleanRoomSpec`) | None non-copyleft (deferred per C-M1) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A (requires 2-person clean-room spec) | Not decoded; review pending |
| **Sony ARW** (`arw.blood`) | YCbCr / 3-comp-in-1-plane sRAW/mRAW | preview-only (`UnsupportedVariant`) | S-TIFF6 (container/tag detection only) | https://www.itu.int/itudoc/itu-t/com16/tiff-fx/docs/tiff6.pdf | Public spec | Steve Carlsen (Aldus) | Not decoded; review pending |
| **Sony ARW / SR2 / ARQ** (`arw.blood`, `arq.blood`) | Encrypted `SR2SubIFD` (`0x7200`/`0x7201`/`0x7221`) | skipped-meta | Not implemented (decryption credited to dcraw author; excluded per C-M1) | — | N/A (excluded) | N/A | Skipped; warning emitted when present |
| **Canon CR2** (`cr2.blood`) | TIFF LE + `CR\x02\x00` + IFD3 `SOF3` LJPEG (1/2/4-comp, 12/14-bit) + `0xC640` `[n, w1, w2]` vertical unslicing; uncompressed `Compression = 1` | decoded | S-TIFF6, S-T81 (Annex H), S-METAEX (`FileTypeDetector.java` magic), factual wire header & `0xC640` `[n, w1, w2]` (no `lclevy` CC-BY-NC-SA text/code copied) | https://www.itu.int/rec/T-REC-T.81-199209-I | Public spec / Apache-2.0 (magic) | ITU-T; Steve Carlsen (Aldus); Drew Noakes | No known blocking patent; review pending |
| **Canon CR2** (`cr2.blood`) | sRAW / mRAW (3-component YCbCr `SOF3`) | preview-only (`UnsupportedVariant`) | S-T81 (`SOF3` component-count check only); chroma-conversion spec lacks non-copyleft source | https://www.itu.int/rec/T-REC-T.81-199209-I | ITU-T Standard (header check only) | ITU-T | Not decoded; review pending |
| **Canon CR2** (`cr2.blood`) | MakerNote `0x00E0` (`SensorInfo`) / `0x4001` (`ColorData`) | skipped-meta | S-METAEX marks both undecoded; no non-copyleft layout used | https://github.com/drewnoakes/metadata-extractor/blob/main/Source/com/drew/metadata/exif/makernotes/CanonMakernoteDirectory.java | Apache-2.0 (tag IDs only) | Drew Noakes and contributors | Skipped; standard `0xC61A/C61D/C68D` read when present |
| **Canon CR3** (`cr3.blood`) | ISOBMFF container (`ftyp` `crx `, `moov`, `uuid`, `CNCV`/`CCTP`/`CTBO`/`CMT1..4`, `trak`/`CRAW`, `PRVW`/`THMB` v0 JPEG, `mdat` bounds) | decoded (container & preview spans only) | S-ISOBMFF, S-TIFF6, S-EXIF, factual UUIDs/FourCCs matching `probe.blood` (zero GPL-3.0 `lclevy/canon_cr3` code) | https://www.iso.org/standard/85596.html | ISO/IEC Standard | ISO/IEC JTC 1/SC 29; CIPA | Container framing only; sensor payload delegated to `crx.blood` |
| **Canon CR3 / CRX** (`crx.blood`) | `CRAW` / `CMP1` CRX lossless & lossy C-RAW bitstream | **gated-off** (`CrxDisabled` / `GatedByPolicy`, `CRX_DECODE_DEFAULT = false`) | P-CRX gate record + S-ISOBMFF `VisualSampleEntry` / `CMP1` box-bounds check only (no bitstream decoder compiled) | https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/9942569 | Active US patent (not implemented) | Hiroshi Oto, Masaki Kitago (Canon) | **Active patent `US9942569B2`** (issued 2018-04-10, anticipated expiry 2036-04-26). Off by default and unimplemented pending counsel review |
| **Canon CR3** (`cr3.blood`) | HDR PQ `PRVW`/`THMB` v1 (`CISZ`/HEIF/HEVC) previews | preview-only (skipped; no software HEVC) | S-ISOBMFF (version byte check only) | https://www.iso.org/standard/85596.html | ISO/IEC Standard | ISO/IEC JTC 1/SC 29 | HEVC patent pools (Via LA, Access Advance, others); no software HEVC decoder |
| **Nikon NEF / NRW** (`nef.blood`) | Uncompressed 12/14/16-bit (packed & aligned `u16`, BE/LE); standard `SOF3` (`Compression = 7`) | decoded | S-TIFF6, S-TIFFEP, S-T81, S-METAEX (`ExifTiffHandler.java`, `NikonType2MakernoteDirectory.java`, `NikonType2MakernoteDescriptor.java`) | https://github.com/drewnoakes/metadata-extractor/blob/main/Source/com/drew/metadata/exif/makernotes/NikonType2MakernoteDirectory.java | Public spec / Apache-2.0 | Steve Carlsen (Aldus); ISO/TC 42; Drew Noakes | No known blocking patent; review pending |
| **Nikon NEF** (`nef.blood`) | HE / HE\* (TicoRAW; `0x0093` = `13`/`14`, TIFF `Compression` = `13`/`14`, or `0xFF10` SOC) | **gated-off** (`NikonHePatentGated`, strictly preview-only) | S-JPEGXS (`0xFF10` SOC marker detection only), P-JXSPOOL | https://www.jpegxspool.com/ | FRAND patent pool (not implemented) | intoPIX / Vectis IP | **Active intoPIX / Vectis IP JPEG XS patent pool.** Never compiled or shipped without a patent license |
| **Nikon NEF / NRW** (`nef.blood`) | Legacy lossless/lossy Huffman (`Compression = 34713`, `0x0093` = `1`/`7`/`8`, `0x0096` linearization curve) | preview-only (`NoCleanRoomSpec`) | None non-copyleft for fixed Huffman tables (flagged in C-M1; `0x0093`/`0x0096` presence detected via S-METAEX only) | https://github.com/drewnoakes/metadata-extractor/blob/main/Source/com/drew/metadata/exif/makernotes/NikonType2MakernoteDirectory.java | Apache-2.0 (tag IDs only) | Drew Noakes (tag IDs); codec N/A | Not decoded; requires 2-person clean-room spec + review |
| **Fujifilm RAF** (`raf.blood`) | Uncompressed 12/14/16-bit Bayer & 6x6 X-Trans (bare or embedded TIFF; strict modulo-6 crop & phase shift) | decoded | S-TIFF6, S-EXIF, S-METAEX (`FileTypeDetector.java`, `RafMetadataReader.java`), factual `FUJIFILMCCD-RAW ` header & TLV tags (`0x0100/0110/0111/0121/0130/0131`) matching `probe.blood` | https://github.com/drewnoakes/metadata-extractor/blob/main/Source/com/drew/imaging/raf/RafMetadataReader.java | Public spec / Apache-2.0 | TSGames, Drew Noakes; Steve Carlsen (Aldus) | No known blocking patent; review pending |
| **Fujifilm RAF** (`raf.blood`) | Compressed RAF (lossless & lossy) | preview-only (`NoCleanRoomSpec`) | None non-copyleft (excluded per C-M1; zero GPL/LGPL `fuji_compressed` code) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A (requires 2-person clean-room spec) | Not decoded; review pending |
| **Fujifilm RAF** (`raf.blood`) | 2-frame / SuperCCD (SR/EXR / rotated layout) | preview-only (`UnsupportedVariant`) | Factual `0x0130` layout & second-frame offset detection only | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A | Not decoded; review pending |
| **Panasonic RW2 / Leica RWL** (`rw2.blood`) | `IIU\0` (`0x0055`) uncompressed 12/14/16-bit (aligned LE `u16` & TIFF packed) + `0x0002..0x0032`, `0x002E` `JpgFromRaw`, `0x0118` | decoded | S-TIFF6, S-EXIF, S-METAEX (`PanasonicRawIFD0Directory.java`, `ExifTiffHandler.java`), factual `0x0009` CFA & `0x000A/000B/002D` IDs | https://github.com/drewnoakes/metadata-extractor/blob/main/Source/com/drew/metadata/exif/PanasonicRawIFD0Directory.java | Public spec / Apache-2.0 | Kevin Mott, Drew Noakes; Steve Carlsen (Aldus) | No known blocking patent; review pending |
| **Panasonic RW2 / Leica RWL** (`rw2.blood`) | Block-compressed v4 (14-px/16-B), v5, v6, v7, v8 | preview-only (`NoCleanRoomSpec`) | None non-copyleft (deferred per C-M1) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A (requires 2-person clean-room spec) | Not decoded; review pending |
| **Olympus / OM System ORF / ORI** (`orf.blood`) | `IIRO`/`IIRS`/`MMOR` uncompressed 12/14/16-bit (aligned `u16` & TIFF packed) + MakerNote `0x2020`/`0x0101` preview & `0x2040`/`0x3000` black/crop/WB | decoded | S-TIFF6, S-METAEX (`ExifTiffHandler.java`, `OlympusMakernoteDirectory.java`, `OlympusCameraSettingsMakernoteDirectory.java`, `OlympusImageProcessingMakernoteDirectory.java`, `OlympusRawInfoMakernoteDirectory.java`) | https://github.com/drewnoakes/metadata-extractor/blob/main/Source/com/drew/metadata/exif/makernotes/OlympusCameraSettingsMakernoteDirectory.java | Public spec / Apache-2.0 | Kevin Mott, Drew Noakes; Steve Carlsen (Aldus) | No known blocking patent; review pending |
| **Olympus / OM System ORF / ORI** (`orf.blood`) | Compressed 12-bit ORF (incl. streams tagged `Compression = 1` with short `StripByteCounts` + MakerNote) | preview-only (`NoCleanRoomSpec`) | None non-copyleft (deferred per C-M1) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A (requires 2-person clean-room spec) | Not decoded; review pending |
| **Pentax PEF** (`pef.blood`) | Uncompressed 12/14/16-bit (aligned & TIFF packed); standard `SOF3` LJPEG (`Compression = 6/7/65535` with `SOF3`) | decoded | S-TIFF6, S-TIFFEP, S-T81 (Annex H) | https://www.itu.int/rec/T-REC-T.81-199209-I | Public spec / ITU-T Standard | Steve Carlsen (Aldus); ITU-T | No known blocking patent; review pending |
| **Pentax PEF** (`pef.blood`) | Proprietary Huffman (`Compression = 65535` non-`SOF3`, `0x0220` / fixed tables) & legacy `32773` | preview-only (`NoCleanRoomSpec`) | None non-copyleft (deferred per C-M1; zero Huffman tables copied) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A (requires 2-person clean-room spec) | Not decoded; review pending |
| **Hasselblad 3FR / FFF** (`threefr.blood`) | Uncompressed 12/14/16-bit & standard byte-stuffed `SOF3` LJPEG (strip & tiled, 1/3-plane) | decoded | S-TIFF6, S-BIGTIFF, S-TIFFEP, S-T81 (Annex H), S-DNG (standard tags) | https://www.itu.int/rec/T-REC-T.81-199209-I | Public spec / ITU-T Standard | Steve Carlsen (Aldus); ITU-T | No known blocking patent; review pending |
| **Hasselblad 3FR / FFF** (`threefr.blood`) | Legacy non-stuffed `0xFF` `SOF3` & JPEG 2000 (`34712`) / proprietary compression | preview-only (`NoCleanRoomSpec`; non-stuffed `SOF3` rejected as `Err`) | Non-ITU-T T.81 variant deferred per C-M1 | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A | Not decoded; review pending |
| **Phase One IIQ** (`iiq.blood`) | Uncompressed 12/14/16-bit TIFF sensor IFD (`CFA`/`LinearRaw`/`BlackIsZero`, `bps >= 12`) | decoded | S-TIFF6, S-TIFFEP, factual `IIII`/`MMMM`/`MMMR`/`CwaR`/`RawC`/`IIQ ` header markers matching `probe.blood` | https://www.itu.int/itudoc/itu-t/com16/tiff-fx/docs/tiff6.pdf | Public spec | Steve Carlsen (Aldus); ISO/TC 42 | No known blocking patent; review pending |
| **Phase One IIQ** (`iiq.blood`) | `IIQ-L`, `IIQ-L14`, `IIQ-L16`, `IIQ-S`, and `IIII`/`MMMM` `CwaR`/`RawC` sensor blocks (incl. files whose IFD0 is only an 8-bit thumbnail) | preview-only (`NoCleanRoomSpec`) | None non-copyleft (deferred per C-M1) | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded) | N/A (requires 2-person clean-room spec) | Not decoded; review pending |
| **Sony ARQ** (`arq.blood`) | Uncompressed 4-channel RGBG 12/14/16-bit linear (chunky & planar, strip & tiled; `0x7000`/`0x7010` inspected) | decoded | S-TIFF6, S-BIGTIFF, S-TIFFEP, S-DNG (`LinearRaw` `34892`) | https://www.itu.int/itudoc/itu-t/com16/tiff-fx/docs/tiff6.pdf | Public spec | Steve Carlsen (Aldus); ISO/TC 42 | No known blocking patent; review pending |
| **Sony ARQ** (`arq.blood`) | Compressed ARQ (`32767` / non-`1`) & unmerged 4-shot / 16-shot 1-plane stacks | preview-only (`NoCleanRoomSpec` / `UnsupportedVariant`) | S-TIFF6 (container/IFD count check only) | https://www.itu.int/itudoc/itu-t/com16/tiff-fx/docs/tiff6.pdf | Public spec | Steve Carlsen (Aldus) | Not decoded; review pending |
| **T3 formats** (`SRF`, `SRW`, `X3F`, `GPR`, `DCR`, `KDC`) | Container probe + embedded preview via `decode_vendor_raw_*` | preview-only (`UnsupportedFormat`) | Scheduled for W7.9 (`GPR` VC-5 MIT/Apache-2.0, `X3F` pending BSD verification); `probe.blood` | https://www.loc.gov/preservation/digital/formats/fdd/fdd000241.shtml | N/A (not decoded in W6.4) | N/A | Deferred to W7.9 |

## Promotion Criteria for Preview-Only Sub-Codecs

A `NoCleanRoomSpec` entry may be promoted to **decoded** only when one of the
following is recorded in this ledger before implementation begins:

1. A published vendor or standards-body specification, or a permissive
   (MIT, BSD-2/3-Clause, Apache-2.0, CC0) implementation whose own provenance
   does not derive from copyleft code; **or**
2. A documented **two-person clean-room** process: Person A writes a pure
   factual prose bitstream specification (no source code, no copied expression)
   and Person B (without access to the copyleft code) implements it in Blood
   and validates against CC0 `raw.pixls.us` captures.

A **gated-off** entry (`CRX` / `US9942569B2`, Nikon `HE`/`HE*` / TicoRAW) may
be enabled only after explicit legal counsel clearance (or patent license /
expiry) and a recorded decision.

## Optics, Lens Profiles & Camera Color Database Ledger (W6.8 — C-M4 / C-M8)

Appended for Wave 6 (`W6.8`). **Zero** `.lcp` files, **zero** lens-profile XML
files (Lensfun CC-BY-SA 3.0 DB is never bundled), and **zero** `cameras.bin`
data files are shipped in this commit. Every user-imported `.lcp` and lens XML
is marked `user_imported = true`, `local_only = true`, and
`embed_policy = .EmbedNever` by default.

| Component (Module) | Scope / Sub-Format | Status | Clean-Room Source / Basis | URL | License | Author / Publisher | Notes / Gate |
|---|---|---|---|---|---|---|---|
| **LCP parser & optics model** (`lcp.blood`) | User-supplied `.lcp` (`stCamera:*` via `pkg/meta/xmp_rdf`): `PerspectiveModel` (Brown–Conrady), `FisheyeModel` (equidistant), `VignetteModel`, `ChromaticRedGreenModel` / `ChromaticBlueGreenModel`, trilinear `(ln f, 1/d, Av)` | decoded (parser only; 0 bundled `.lcp`) | Adobe Camera Model 1.0 Technical Report (2010), ISO 16684-1 (XMP), Brown (1966/1971) & Conrady (1919) distortion equations | http://download.macromedia.com/pub/labs/lensprofile_creator/lensprofile_creator_cameramodel.pdf | Public technical report (parser only; vendor `.lcp` files remain proprietary and are never bundled) | Adobe Systems Inc.; Duane C. Brown | DTD/XXE/custom-entity rejected via `meta.parse_xmp`; `local_only = true`, `EmbedNever` default |
| **User-imported lens XML** (`lens_xml.blood`) | User-supplied `<lensdatabase>` v1/v2: `ptlens`/`poly3`/`poly5`/`acm` distortion, `linear`/`poly3`/`acm` TCA, `pa`/`acm` vignetting, crop-factor scaling | decoded (parser only; 0 bundled XML) | Public mathematical definitions of radial polynomial & Brown–Conrady models; factual XML element/attribute names only (zero Lensfun LGPL code; zero CC-BY-SA XML bundled) | — | Clean-room math (MIT, ours); user's own imported XML stays local-only | Bleed (clean-room) | Strict DTD/XXE/custom-entity rejection over `pkg/xml`; `local_only = true`, `EmbedNever` |
| **MakerNote lens — Fujifilm** (`makernote_lens.blood`) | `0xF00B` (distortion), `0xF00F` (lateral CA), `0xF010` (vignetting) `SRATIONAL` radial knot tables | decoded (JPEG-residual-gated) | S-TIFF6, S-EXIF, factual numeric tag IDs & `SRATIONAL` radial-table layout (zero ExifTool/LibRaw/darktable code) | https://www.itu.int/itudoc/itu-t/com16/tiff-fx/docs/tiff6.pdf | Public spec / factual tag IDs | Aldus; CIPA (container); factual IDs | `requires_jpeg_check = true`; verify `<= 1 px` vs embedded JPEG on corpus before auto-apply (C-M8) |
| **MakerNote lens — Panasonic** (`makernote_lens.blood`) | `0x0119` (`DistortionInfo`, `int16s[16]`, indices `2/4/5/7/8/9/11/12`, `1/(1 + v[5]/32768)`) | decoded (JPEG-residual-gated) | S-METAEX (`PanasonicRawIFD0Directory.java`, `PanasonicRawDistortionDirectory.java`, `PanasonicRawDistortionDescriptor.java`; tag IDs & field indices only, no code copied) | https://github.com/drewnoakes/metadata-extractor/blob/main/Source/com/drew/metadata/exif/PanasonicRawDistortionDirectory.java | Apache-2.0 (tag IDs / indices only) | Drew Noakes, Kevin Mott, and contributors | `requires_jpeg_check = true`; verify `<= 1 px` vs embedded JPEG on corpus before auto-apply (C-M8) |
| **MakerNote lens — Olympus / OM System** (`makernote_lens.blood`) | `0x2040` (`ImageProcessing`): `0x1011` (`DistortionCorrection2`), `0x0800` (`LensDistortionParams`, `float[9]`), `0x0801` (`LensShadingParams`, `uint16[16]`) | decoded (JPEG-residual-gated) | S-METAEX (`OlympusImageProcessingMakernoteDirectory.java`; tag IDs & element types only, no code copied). Vendor has not published `0x0800`/`0x0801` coefficient-order spec | https://github.com/drewnoakes/metadata-extractor/blob/main/Source/com/drew/metadata/exif/makernotes/OlympusImageProcessingMakernoteDirectory.java | Apache-2.0 (tag IDs / types only) | Kevin Mott, Drew Noakes, and contributors | `requires_jpeg_check = true`; MUST verify `<= 1 px` vs embedded JPEG on corpus before auto-apply (C-M8) |
| **MakerNote lens — Sony** (`makernote_lens.blood`) | Unencrypted raw SubIFD / MakerNote `0x7032` (vignetting, `int16s[17]`), `0x7035` (lateral CA, `int16s[33]`), `0x7037` (distortion, `int16s[17]`) | decoded (JPEG-residual-gated) | S-TIFF6 + factual tag IDs, count-prefixed `int16s` lengths, and fixed-point scaling (`2^-14` distortion/shading, `2^-21` CA); encrypted `SR2SubIFD` (`0x7200/0x7201/0x7221`) is NOT read | https://www.itu.int/itudoc/itu-t/com16/tiff-fx/docs/tiff6.pdf | Public spec / factual tag IDs | Aldus (container); factual IDs | Scaling conventions vary across body generations; `requires_jpeg_check = true` (`<= 1 px` gate, C-M8) |
| **MakerNote lens — Nikon & Canon** (`makernote_lens.blood`) | Nikon `0x002A`/`0x002B`, Canon `0x4010`/`0x4018`, and all other non-allowlisted vendors | **skipped-meta (unsupported, C-M8)** | Explicitly rejected per C-M8 (camera setting flags, not correction tables) | — | N/A (not decoded) | N/A | Always returns `correction: .None` (`UnsupportedVendor`) with note |
| **Camera DB & `camdb_build`** (`camera_db.blood`, `tools/camdb_build/main.blood`) | `BDCB` v1 `cameras.bin` (LE, CRC32 + SHA-256), `C-M4` CC0 camera-origin DNG validator, 4-tier resolver, top-100 coverage report | implemented (0 bundled `cameras.bin`) | S-DNG, S-TIFF6, S-EXIF; accepts only `CC0`/`CC0-1.0` camera-origin DNGs (rejects converter `Software`, `OriginalRawFile*`, converter `DNGPrivateData`, `com.adobe` calibration sig, and `flashraw` / `cameras.xml` / `camconst.json`) | https://helpx.adobe.com/content/dam/help/en/photoshop/pdf/DNG_Spec_1_7_1_0.pdf | MIT (code); CC0-1.0 / MIT (allowed DB rows only) | Bleed (clean-room) | Generic fallback derived solely from IEC 61966-2-1 sRGB primaries via `pkg/cms` |
| **CIEDE2000 & 24-patch solver** (`camera_db.blood`) | `delta_e_2000` (`k_L=k_C=k_H=1`), `solve_colorchecker_24` (white-point-constrained ridge LS + monotonic `ΔE00` refinement) | implemented | Sharma, Wu & Dalal (2005), *Color Research & Application* 30(1):21–30; McCamy, Marcus & Davidson (1976) 24-patch chart + published CIE D50/2° `L*a*b*` reference values; standard Tikhonov/ridge regression | https://hajim.rochester.edu/ece/sites/gsharma/papers/CIEDE2000CRNAFeb05.pdf | Published academic formula / factual colorimetric measurements | Gaurav Sharma, Wencheng Wu, Edul N. Dalal | Verified against Sharma–Wu–Dalal Table 1 pairs (`< 1e-4`) |
| **Tier-4 JPEG-guided CCM fit** (`jpeg_fit.blood`) | Downsampled linear RAW vs embedded sRGB JPEG, gamma/exposure inversion, white-point-constrained ridge `3x3` fit, held-out `ΔE00` gate | implemented | Standard weighted ridge regression, IEC 61966-2-1 sRGB transfer/primaries (via `pkg/cms` & `color_dcp.blood`), CIEDE2000 | — | MIT (ours, clean-room) | Bleed (clean-room) | Falls back to generic CMOS matrix + `raw.matrix_fallback` `ImportIssue` on gate failure; badge `"Estimated color profile · Import .dcp"` |
