# Physical Book Tracking & UHF RFID Plan (Tier 3)

**Written for:** Samuel Ahuno and future Neolibrary sessions (Claude Code and Antigravity).
**Date:** 2026-12-02.
**Status:** Software foundation built and live (PR #433, zero database migrations). Phase 0 hardware bench test is next.

## 1. System goal

Know where every physical book was last seen—Home shelf, backpack, Work office, or lent to a colleague—with near-zero manual logging, directly inside Neolibrary.

The system pairs two strengths:
- **UHF RFID (paper-thin, battery-free radio stickers read from 1 to 5 meters away)** to sense books leaving or returning in a backpack automatically, and to find buried books with a handheld Geiger-counter wand.
- **Visual shelf maps** inside Neolibrary (`Status → Physical` and a slide-over Shelf Spotlight drawer) so you can find a book on a crowded shelf by eye without wiring an antenna into every wooden shelf.

## 2. Decisions recorded on 2026-12-02

1. **Tier 3 UHF RFID, de-risked with a Phase 0 bench test first:** Prove tags read reliably inside real books sitting next to a MacBook in Samuel's real backpack before spending $1,000+ on fixed antennas or a handheld wand.
2. **Inside Neolibrary, Option A UI (Quiet Badges + Spotlight Drawer):** Physical copies live inside the existing `Books` shelf with one quiet location line underneath each tracked cover, a `Physical` filter pill in the `Status` row, a slide-over Shelf Spotlight and 3-second RFID pairing drawer, and an inline `Paper copy` bar on each book's page. Digital-only books look unchanged.
3. **Zero workplace network hardware:** Never plug a networked RFID reader into hospital or research-center Ethernet/Wi-Fi. Keep the fixed networked reader at Home; at Work, use handheld wand sweeps or (optionally in Phase 3) a tiny USB-C desk pad plugged into Samuel's own Mac.

## 3. Software already built and live (PR #433)

All four phases share the same backend and UI, already deployed with zero database migrations:
- **Storage & RFID state machine (`lib/library/physical.ts`):** Stores per-user physical copies, RFID stations, live unpaired scans, and iPhone presence in `app_settings` (`physical-library:<ownerId>`). Enforces EPC (the unique serial number stored on each sticker) normalization and uniqueness, creates paper-only books when needed, deduplicates repeated reads within 15 minutes, transitions books from Home bag-drop → In bag → Work using iPhone presence, and flags books missing during handheld wand shelf sweeps.
- **Dual-auth APIs (`app/api/physical/route.ts`, `app/api/physical/rfid/route.ts`):** Accept either a signed-in browser session cookie or a Neolibrary API token (`Authorization: Bearer nl_...`, created under **Your data → Agent access**).
- **Option A UI (`components/physical/`):** `PhysicalDrawer.tsx` (polls every 2.5 s while open so newly scanned USB-C tags show a 1-click `Pair now` banner), `PhysicalShelfView.tsx` (`/library?physical=1`), `PhysicalBookControl.tsx` (`/books/[id]`), and `LibraryCarouselWithPhysical.tsx` (`/library`).
- **Phase 0 USB-C bridge (`scripts/rfid-bridge.py`):** ThingMagic M7E-Hecto USB-C serial driver with `--bench-test`, `--sync`, `--sweep`, and hardware-free `--simulate` modes.

## 4. Five radio physics traps and exact fixes

1. **Paper detuning:** Standard retail UHF tags lose range on paper because paper shifts the radio frequency. **Fix:** Use paper-tuned UHF inlays with high-sensitivity chips (such as Impinj Monza M730/M830 or Alien Higgs-9 book labels).
2. **Tag shadowing in stacked books:** Putting every sticker in the exact same corner inside the back cover causes stacked tags to block each other's radio signal. **Fix:** Use the library **3-position vertical stagger** inside the back cover—rotate Top (about 1/4 inch from top edge) → Middle → Bottom (about 3/4 inch from bottom edge) as you tag books.
3. **Doorway direction blindness:** A single doorway antenna cannot tell whether you walked out or walked in, and high power can accidentally read shelves in adjacent rooms. **Fix:** Put low-power antennas at a dedicated **Home bag-drop mat** (~1 m read zone) paired with an **iPhone Home Wi-Fi departure signal** (`POST /api/physical/rfid` with `{ "kind": "presence", "zone": "away" }`).
4. **MacBook and body shielding:** Water (human body) and aluminum (a MacBook inside your backpack) block UHF waves from one side. **Fix:** Use two circular-polarized antennas (sending spiral radio waves that read books in any orientation) angled from opposing sides of the Home bag-drop.
5. **US radio frequency rule:** Every reader, antenna, and tag purchased for the US must match **FCC North America (902–928 MHz)**, never European ETSI (865–868 MHz).

## 5. Verified shopping list and phased budget (checked 2026-12-02)

### Phase 0 — Bench Pilot (~$330–$390; zero wasted hardware)

| Item | Store | Exact SKU | Qty | Price | Notes |
|---|---|---|---|---|---|
| **SparkFun Simultaneous RFID Reader – M7E Hecto** | sparkfun.com | `WRL-24738` | 1 | $309.95 | FCC US, USB-C (bring any USB-C data cable), built-in 60 cm antenna, U.FL port for external antenna later. Reused later as your Home tagging pad or Phase 3 Work desk pad. |
| **UHF RFID H9 Tag – 70mm × 20mm (Adhesive)** | sparkfun.com | `WRL-31965` | 25–30 | ~$15–$30 | Paper-thin adhesive UHF stickers in the same SparkFun cart. *(Older SKUs `WRL-14151` and `WRL-20228` are retired.)* |
| **Passive UHF RFID Tag Sample Pack** *(optional)* | atlasrfidstore.com | Sample Pack | 1 | ~$44.00 | Lets you test paper-tuned **Impinj M730** inlays (e.g., Avery Dennison Miniweb/Squarewave) side-by-side against SparkFun H9 tags before buying a 500-tag roll. |

### Phase 1 — Automatic Home Bag-Drop Station (~$550–$750 after Phase 0 passes)

| Item | Qty | Est. cost | Notes |
|---|---|---|---|
| **Used/refurbished Impinj Speedway Revolution R420** (4-port PoE Ethernet fixed reader, **FCC US model**) | 1 | $270–$360 | eBay refurbished (vs. $1,400–$2,200 new). Supports up to 4 antennas from one box. |
| **Circular-polarized flat UHF antennas** (Times-7 A5020 SlimLine new at $150–$180 each, or used commercial panels at $50–$100) + low-loss coax | 2 | $180–$360 | Placed on opposing sides of your Home backpack drop spot. |
| **Raspberry Pi 4 or 5 + power/PoE** | 1 | $50–$75 | Runs a small local filter script that sends clean arrival/departure events to Neolibrary. |
| **Paper-tuned UHF library stickers** (winning tag model from Phase 0, Impinj M730/M830 or H9) | 500 | $75–$125 | Applied lazily over time using the 3-position stagger rule. |

### Phase 2 — Handheld Geiger-Counter Wand (~$450–$650 after Phase 1)

| Option | Est. cost | Notes |
|---|---|---|
| **Chainway R6** (Bluetooth 5.0 iPhone sled, Impinj E710 chip, optional 2D barcode scanner, 5,200 mAh battery) | $450–$650 | Recommended for best cost/performance + built-in 2D barcode scanner for 3-second tagging. |
| **Unitech RP902 MFi** or **TSL 1153** *(compact pocket alternative)* | $800–$1,200+ | Apple MFi-certified pocket readers (TSL works with the native *RFID Tag Finder* Geiger app). |

### Phase 3 — Optional Work Desk Pad & Shelf Photos ($0 extra hardware)

- Reuse the Phase 0 SparkFun M7E Hecto (`WRL-24738`) tucked under your Work desk blotter, plugged via USB-C into your own Mac (never touching workplace Ethernet/Wi-Fi).
- Optional phone-camera shelf video/photo mapping to auto-catalog untouched bookcases and detect shelf gaps visually.

## 6. Phase 0 10-minute bench test checklist

Install the serial library once on macOS (`pip install pyserial`), plug in the M7E Hecto via USB-C, find the port (`ls /dev/cu.usb*`), and run:

1. **Staggered stack test:** Stick tags inside 10 real books (inside back cover, rotating Top → Middle → Bottom), stack all 10 flat on the reader, and run:
   ```bash
   python3 scripts/rfid-bridge.py --bench-test --port /dev/cu.usbserial-XXXX --expect 10
   ```
   *(Pass: 10/10 unique tags detected consistently. If a tag drops, raise `--power` gradually from `2000` toward `2500`.)*
2. **Backpack + MacBook test:** Place 3 tagged books in your real backpack right beside your MacBook and run `--bench-test --expect 3` from both sides of the bag. Confirms read margin and whether Phase 1 requires 2 opposing antennas.
3. **Live Neolibrary 3-second pairing check:** Create an API token in Neolibrary (**Your data → Agent access**), run:
   ```bash
   python3 scripts/rfid-bridge.py --sync --port /dev/cu.usbserial-XXXX \
     --url https://<your-neolibrary-url> --token <your-token> \
     --station bench-pad --zone home --location "Home · Study desk"
   ```
   Open **Books → Physical** in Neolibrary and confirm the live `New sticker E280-... detected` banner pairs with a book in one click.

## 7. Fast tagging workflow (no weekend marathon)

1. **Tag top 30 active books first (15 minutes):** Peel a sticker, place it inside the back cover (Top → Middle → Bottom rotation), set the book on the M7E Hecto pad, and click `Pair now` in Neolibrary (~3 seconds per book).
2. **Lazy tagging thereafter:** Keep the roll of stickers at your desk. Whenever you pull an untagged book off a shelf to read or pack for Work, drop a sticker inside the back cover. Every book you actively touch becomes radio-tracked naturally.

## 8. Phased rollout & "Done when" criteria

- **Phase 0 (Next):** `scripts/rfid-bridge.py --bench-test` passes 10/10 stacked books and 3/3 books in your real backpack beside your MacBook, and live 3-second pairing works against production Neolibrary.
- **Phase 1 (After Phase 0):** Home Impinj R420 + 2 opposing antennas + Raspberry Pi daemon + iPhone Shortcuts Home/Work Wi-Fi automation live; carrying a tagged book from Home to Work updates Neolibrary automatically with zero taps.
- **Phase 2 (After Phase 1):** Handheld Bluetooth UHF wand sweeps a full bookcase in under 5 seconds (`kind: "sweep"`) and locates a single hidden book via Geiger beeps.
- **Phase 3 (Optional):** Phase 0 M7E Hecto pad reused under Work desk blotter + optional shelf-photo visual diffing.
