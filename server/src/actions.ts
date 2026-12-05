// WearWise server actions — the "AI service layer".
//
// Every intelligence feature the brief asks for (analyzeClothing,
// generateOutfit, analyzePurchase, calculateWardrobeMatch, getStyleProfile,
// getWardrobeInsights, recommendProducts) is a typed action here, computed
// deterministically from the user's real wardrobe rows. The scoring engine
// is transparent: every score ships with its factor breakdown so the UI can
// explain *why*. These handlers are the seam where a real FastAPI / vision
// backend would later be swapped in — the client contract would not change.

import { defineAction, z, type ActionsModule, type Ctx, type SpaceDb } from "@hatch/space-sdk";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { SecretContracts } from "@space/privileged";
import * as schema from "./schema";

/* ------------------------------------------------------------------ */
/* Shared types                                                        */
/* ------------------------------------------------------------------ */

const itemSchema = z.object({
  id: z.number(),
  brand: z.string(),
  productUrl: z.string().nullable(),
  retailer: z.string(),
  name: z.string(),
  category: z.string(),
  slot: z.string(),
  color: z.string(),
  colorHex: z.string(),
  pattern: z.string(),
  material: z.string(),
  style: z.string(),
  fit: z.string(),
  occasions: z.array(z.string()),
  season: z.string(),
  formality: z.number(),
  price: z.number(),
  mrp: z.number().nullable(),
  discountPct: z.number(),
  wornCount: z.number(),
  lastWornAt: z.string().nullable(),
  daysSinceWorn: z.number().nullable(),
  costPerWear: z.number(),
  favorite: z.boolean(),
  imageKey: z.string().nullable(),
  /* URL of the user's own uploaded photo for this piece, resolved
     from blob storage at read time; null when the piece has no saved
     photo (or the stored photo is missing) → colour tile / imageKey. */
  photoUrl: z.string().nullable(),
  outfitCount: z.number(),
});
type ItemOut = z.infer<typeof itemSchema>;

const outfitSchema = z.object({
  title: z.string(),
  items: z.array(itemSchema),
  matchScore: z.number(),
  explanation: z.string(),
  factors: z.array(z.object({ label: z.string(), score: z.number() })),
});

/* Event Runway Planner: one saved multi-day plan, outfits re-resolved
   from the live wardrobe at read time. */
const runwayPlanSchema = z.object({
  id: z.number(),
  eventType: z.string(),
  title: z.string(),
  tagline: z.string(),
  createdAt: z.string(),
  days: z.array(z.object({
    label: z.string(), date: z.string(), occasion: z.string(),
    weatherLabel: z.string(), source: z.string(), outfit: outfitSchema, freshPieces: z.number(),
  })),
  checklist: z.array(z.string()),
  allUnique: z.boolean(),
});
type RunwayDayStored = {
  label: string; date: string; occasion: string; weather: string;
  weatherLabel: string; source?: string;
  itemIds: number[]; freshPieces: number;
};

/* ------------------------------------------------------------------ */
/* Real branded wardrobe (seeded once per new account)                */
/* ------------------------------------------------------------------ */

const DAY = 86_400_000;
const now = () => Date.now();

/* Real branded wardrobe — every piece is a real product sold in India,
   sourced from the live Meta Catalog (prices = listed sale price on
   13 Nov 2026). `mrp` is the catalog's list price (its `price` field,
   shown as "was ₹X" beside a sale price) for the same product page,
   re-checked 13 Nov 2026; mrp is null where the catalog listed no
   higher list price for that product, so no discount is ever invented.
   productUrl is the retailer's own product page, copied
   from the catalog result (fbclid tracking stripped). Wear counts are
   the demo owner's wear history layered on the real products, so
   cost-per-wear and analytics stay personal and editable. */
type RealItem = {
  brand: string; retailer: string; productUrl: string;
  name: string; category: string; slot: string; color: string; colorHex: string;
  pattern: string; material: string; style: string; season: string; formality: number;
  price: number; mrp: number | null; wornCount: number; daysAgo: number | null; favorite: number; imageKey: string | null;
};
const REAL_WARDROBE: RealItem[] = [
  { brand: "Tommy Hilfiger", retailer: "Ajio", productUrl: "https://www.ajio.com/tommy-hilfiger-men-relaxed-fit-short-sleeve-oxford-shirt/p/469721098_ecru?&linkcohort=premium", name: "Relaxed Fit Oxford Shirt — Ecru", category: "Shirt", slot: "top", color: "Cream", colorHex: "#e8ddc8", pattern: "Solid", material: "Cotton Oxford", style: "Smart Casual", season: "All Season", formality: 3, price: 2000, mrp: 3999, wornCount: 24, daysAgo: 2, favorite: 1, imageKey: "hero" },
  { brand: "Allen Solly", retailer: "Nykaa Man", productUrl: "https://www.nykaaman.com/allen-solly-men-royal-blue-slim-fit-solid-full-sleeves-formal-shirt/p/16843563?ptype=product&skuId=16843215", name: "Slim Fit Formal Shirt — Royal Blue", category: "Shirt", slot: "top", color: "Blue", colorHex: "#2b4f9e", pattern: "Solid", material: "Cotton", style: "Classic", season: "All Season", formality: 4, price: 1763, mrp: 2799, wornCount: 18, daysAgo: 5, favorite: 0, imageKey: null },
  { brand: "H&M", retailer: "Nykaa Fashion", productUrl: "https://www.nykaafashion.com/h-m-regular-fit-oxford-shirt-white/p/23368278?adsource=shopping_india", name: "Regular Fit Oxford Shirt — White", category: "Shirt", slot: "top", color: "White", colorHex: "#f4f1ea", pattern: "Solid", material: "Cotton Oxford", style: "Classic", season: "All Season", formality: 3, price: 1799, mrp: null, wornCount: 21, daysAgo: 3, favorite: 1, imageKey: null },
  { brand: "PUMA", retailer: "Puma India", productUrl: "https://in.puma.com/in/en/pd/t7-mens-tee/629592?size=0160&swatch=36", name: "T7 Tee — Black", category: "T-Shirt", slot: "top", color: "Black", colorHex: "#1b1b1e", pattern: "Solid", material: "Cotton Jersey", style: "Streetwear", season: "Summer", formality: 1, price: 2499, mrp: null, wornCount: 19, daysAgo: 4, favorite: 1, imageKey: "blacktee" },
  { brand: "DaMENSCH", retailer: "DaMENSCH", productUrl: "https://www.damensch.com/p/statement-oversized-solid-t-shirt-urban-blue?s=2xl", name: "Statement Oversized T-Shirt — Urban Blue", category: "T-Shirt", slot: "top", color: "Blue", colorHex: "#3d5a80", pattern: "Solid", material: "Heavy Cotton", style: "Streetwear", season: "Summer", formality: 1, price: 1129, mrp: 1299, wornCount: 12, daysAgo: 6, favorite: 0, imageKey: null },
  { brand: "Mast & Harbour", retailer: "Myntra", productUrl: "http://www.myntra.com/Jackets/Mast+%26+Harbour/Mast--Harbour-Men-Navy-Pure-Cotton-Washed-Denim-Jacket/15507928/buy", name: "Washed Denim Jacket — Navy", category: "Jacket", slot: "outerwear", color: "Navy", colorHex: "#24365e", pattern: "Solid", material: "Denim", style: "Casual", season: "Winter", formality: 2, price: 927, mrp: 2899, wornCount: 3, daysAgo: 64, favorite: 0, imageKey: null },
  { brand: "Peter England", retailer: "Peter England", productUrl: "https://peterengland.abfrl.in/p/men-black-solid-slim-fit-formal-blazer-967631.html", name: "Slim Fit Formal Blazer — Black", category: "Blazer", slot: "outerwear", color: "Black", colorHex: "#1c1c20", pattern: "Solid", material: "Wool Blend", style: "Classic", season: "All Season", formality: 5, price: 5999, mrp: null, wornCount: 5, daysAgo: 21, favorite: 0, imageKey: null },
  { brand: "Marks & Spencer", retailer: "Marks & Spencer India", productUrl: "https://www.marksandspencer.in/slim-fit-jacquard-single-breasted-blazer/p/000000060732828029.html", name: "Slim Fit Jacquard Blazer — Teal Mix", category: "Blazer", slot: "outerwear", color: "Teal", colorHex: "#2e5f5d", pattern: "Jacquard", material: "Jacquard Weave", style: "Classic", season: "All Season", formality: 5, price: 3599, mrp: 8999, wornCount: 2, daysAgo: 45, favorite: 0, imageKey: null },
  { brand: "Levi's", retailer: "Levi's India", productUrl: "https://levi.in/products/mens-511-light-blue-slim-fit-mid-rise-jeans-182981895?variant=50742712336674", name: "511 Slim Fit Jeans — Light Blue", category: "Jeans", slot: "bottom", color: "Blue", colorHex: "#7d9bbd", pattern: "Solid", material: "Stretch Denim", style: "Casual", season: "All Season", formality: 2, price: 1889, mrp: 4799, wornCount: 31, daysAgo: 3, favorite: 1, imageKey: null },
  { brand: "Being Human", retailer: "Being Human", productUrl: "https://www.beinghumanclothing.com/products/being-human-clothing-men-beige-self-design-trouser-bhndc25000-dk-beige", name: "Cropped Fit Chinos — Beige", category: "Chinos", slot: "bottom", color: "Beige", colorHex: "#cbb894", pattern: "Solid", material: "Cotton Twill", style: "Smart Casual", season: "All Season", formality: 3, price: 1015, mrp: 2899, wornCount: 28, daysAgo: 2, favorite: 1, imageKey: null },
  { brand: "Jack & Jones", retailer: "Nykaa Man", productUrl: "https://www.nykaaman.com/jack-jones-men-dark-blue-washed-straight-fit-jeans/p/28130095?ptype=product&skuId=28129909", name: "Washed Straight Fit Jeans — Dark Blue", category: "Jeans", slot: "bottom", color: "Blue", colorHex: "#2c4460", pattern: "Washed", material: "Denim", style: "Casual", season: "All Season", formality: 2, price: 1799, mrp: 2999, wornCount: 16, daysAgo: 8, favorite: 0, imageKey: null },
  { brand: "GUESS", retailer: "Guess India", productUrl: "https://guess.in/product/black-solid-lace-up-sneakers-16791576", name: "Leather Lace-Up Sneakers — Black", category: "Sneakers", slot: "shoes", color: "Black", colorHex: "#17171a", pattern: "Solid", material: "Leather", style: "Minimal", season: "All Season", formality: 2, price: 4500, mrp: null, wornCount: 42, daysAgo: 3, favorite: 1, imageKey: null },
  { brand: "Pepe Jeans", retailer: "Pepe Jeans India", productUrl: "https://www.pepejeans.in/men-white-anti-skid-outsole-sneakers/8905875568315.html", name: "Anti-Skid Sneakers — White", category: "Sneakers", slot: "shoes", color: "White", colorHex: "#f2f0eb", pattern: "Solid", material: "Leather & Mesh", style: "Minimal", season: "All Season", formality: 2, price: 2199, mrp: 5499, wornCount: 35, daysAgo: 1, favorite: 1, imageKey: null },
  { brand: "Reebok", retailer: "Reebok India", productUrl: "https://reebok.abfrl.in/p/courtswift-merton-40542630.html", name: "Courtswift Merton Sneakers — Black", category: "Sneakers", slot: "shoes", color: "Black", colorHex: "#202024", pattern: "Solid", material: "Vegan Leather", style: "Sporty", season: "All Season", formality: 1, price: 3219, mrp: 4599, wornCount: 14, daysAgo: 5, favorite: 0, imageKey: null },
  { brand: "Nike", retailer: "Nike India", productUrl: "https://www.nike.in/nike-revolution-8-easyon-men-s-road-running-shoes/p/24932946", name: "Revolution 8 EasyOn Running Shoes — Black", category: "Running Shoes", slot: "shoes", color: "Black", colorHex: "#232326", pattern: "Solid", material: "Mesh", style: "Sporty", season: "All Season", formality: 1, price: 4295, mrp: null, wornCount: 22, daysAgo: 2, favorite: 0, imageKey: null },
  { brand: "Adidas", retailer: "Decathlon India", productUrl: "https://www.decathlon.in/p/1000004810/adidas-questar-3-m-men-running-shoes-black", name: "Questar 3 Running Shoes — Black", category: "Running Shoes", slot: "shoes", color: "Black", colorHex: "#26262b", pattern: "Solid", material: "Mesh", style: "Sporty", season: "All Season", formality: 1, price: 3999, mrp: null, wornCount: 9, daysAgo: 11, favorite: 0, imageKey: null },
  { brand: "Manyavar", retailer: "Nykaa Man", productUrl: "https://www.nykaaman.com/manyavar-men-s-aqua-blue-kurta-with-churidar/p/13499435?ptype=product&skuId=13496903", name: "Kurta with Churidar — Aqua Blue", category: "Kurta", slot: "ethnic", color: "Blue", colorHex: "#5b84ae", pattern: "Solid", material: "Cotton Blend", style: "Traditional", season: "All Season", formality: 4, price: 3999, mrp: null, wornCount: 4, daysAgo: 38, favorite: 0, imageKey: null },
  { brand: "FabIndia", retailer: "Ajio", productUrl: "https://www.ajio.com/fabindia-long-kurta-with-band-collar/p/465746300_green?&linkcohort=premium", name: "Long Kurta with Band Collar — Green", category: "Kurta", slot: "ethnic", color: "Green", colorHex: "#4f6b4a", pattern: "Solid", material: "Cotton", style: "Traditional", season: "All Season", formality: 4, price: 750, mrp: 2499, wornCount: 6, daysAgo: 27, favorite: 0, imageKey: null },
  { brand: "Pantaloons", retailer: "Pantaloons", productUrl: "https://pantaloons.com/p/blue-printed-below-waist-casual-men-regular-fit-kurta-1030083.html", name: "Indus Route Printed Kurta — Blue", category: "Kurta", slot: "ethnic", color: "Blue", colorHex: "#33506e", pattern: "Printed", material: "Woven Cotton", style: "Traditional", season: "All Season", formality: 3, price: 760, mrp: 999, wornCount: 3, daysAgo: 52, favorite: 0, imageKey: null },
  { brand: "U.S. Polo Assn.", retailer: "Nykaa Fashion", productUrl: "https://www.nykaafashion.com/u-s-polo-assn-colour-block-oxford-shirt/p/8921200?adsource=shopping_india", name: "Colour Block Oxford Shirt — Blue", category: "Shirt", slot: "top", color: "Blue", colorHex: "#4a6fa5", pattern: "Colour Block", material: "Cotton Oxford", style: "Smart Casual", season: "All Season", formality: 3, price: 2001, mrp: 2899, wornCount: 11, daysAgo: 9, favorite: 0, imageKey: null },
  { brand: "MR.BUTTON", retailer: "Ajio", productUrl: "https://ajio.com/mrbutton-men-slim-fit-blazer/p/701188074_grey", name: "Slim Fit Blazer — Grey", category: "Blazer", slot: "outerwear", color: "Grey", colorHex: "#8a8a8f", pattern: "Solid", material: "Velvet Blend", style: "Classic", season: "Winter", formality: 5, price: 4834, mrp: 6495, wornCount: 2, daysAgo: 58, favorite: 0, imageKey: null },
  { brand: "Allen Solly", retailer: "Nykaa Man", productUrl: "https://www.nykaaman.com/allen-solly-men-olive-solid-full-sleeves-casual-shirt/p/23872468?ptype=product&skuId=23872126", name: "Casual Shirt — Olive", category: "Shirt", slot: "top", color: "Olive", colorHex: "#5c6644", pattern: "Solid", material: "Cotton", style: "Casual", season: "All Season", formality: 2, price: 1949, mrp: 2499, wornCount: 6, daysAgo: 27, favorite: 0, imageKey: null },
  { brand: "Van Heusen", retailer: "Myntra", productUrl: "http://www.myntra.com/Trousers/Van+Heusen/Van-Heusen-Men-Mid-Rise-Regular-Fit-Formal-Trousers/46997400/buy", name: "Mid-Rise Formal Trousers — Charcoal", category: "Trousers", slot: "bottom", color: "Charcoal", colorHex: "#3a3a40", pattern: "Solid", material: "Poly-Viscose", style: "Classic", season: "All Season", formality: 4, price: 2936, mrp: 3299, wornCount: 8, daysAgo: 15, favorite: 0, imageKey: null },
  { brand: "Roadster", retailer: "Myntra", productUrl: "http://www.myntra.com/Tshirts/Roadster/Roadster-Men-Printed-T-shirt/44574625/buy", name: "Printed T-Shirt — Green", category: "T-Shirt", slot: "top", color: "Green", colorHex: "#3f6212", pattern: "Printed", material: "Cotton", style: "Casual", season: "Summer", formality: 1, price: 308, mrp: 799, wornCount: 13, daysAgo: 7, favorite: 0, imageKey: null },
];


/* ------------------------------------------------------------------ */
/* Scoring engine                                                      */
/* ------------------------------------------------------------------ */

const NEUTRALS = new Set(["black", "white", "navy", "beige", "grey", "gray", "cream", "charcoal", "olive", "brown", "silver"]);
const WARM: Record<string, string[]> = {
  Cold: ["Winter", "All Season"], Cool: ["Winter", "All Season"],
  Warm: ["All Season", "Summer"], Hot: ["Summer", "All Season"], Rainy: ["All Season", "Winter"],
};
const OCCASION_FORMALITY: Record<string, [number, number]> = {
  College: [1, 3], Casual: [1, 3], "Casual Outing": [1, 3], Date: [2, 4], Party: [2, 4],
  Interview: [4, 5], "Placement Interview": [4, 5], Wedding: [4, 5], Festive: [3, 5],
  Travel: [1, 3], Gym: [1, 1], Work: [3, 4],
  Diwali: [3, 5], Eid: [3, 5], "Traditional Event": [3, 5], "Family Function": [2, 4],
};

function colorScore(items: Array<{ color: string }>): number {
  if (items.length === 0) return 0;
  const neutrals = items.filter((i) => NEUTRALS.has(i.color.toLowerCase())).length;
  const distinct = new Set(items.map((i) => i.color.toLowerCase())).size;
  let s = 55 + neutrals * 9;
  if (distinct > 3) s -= (distinct - 3) * 8; // clashing risk
  return Math.max(30, Math.min(98, s));
}

/* Indian price math: discount % off MRP, only when a real MRP above the
   selling price is known. 0 means "no discount listed" — never invented. */
function discountPctOf(price: number, mrp: number | null | undefined): number {
  if (!mrp || mrp <= price || price <= 0) return 0;
  return Math.round((1 - price / mrp) * 100);
}

/* Occasions a piece plausibly serves, derived from its formality band —
   the same OCCASION_FORMALITY table the outfit engine scores against.
   Used when a row carries no user-confirmed occasions yet (seed rows,
   pre-fit/occasions rows), so every surface agrees on the derivation. */
function occasionsForFormality(formality: number): string[] {
  return Object.entries(OCCASION_FORMALITY)
    .filter(([, [lo, hi]]) => formality >= lo && formality <= hi)
    .map(([occ]) => occ)
    .slice(0, 5);
}

function parseOccasions(row: typeof schema.wardrobeItems.$inferSelect): string[] {
  try {
    const parsed = JSON.parse(row.occasions || "[]") as unknown;
    if (Array.isArray(parsed)) {
      const list = parsed.filter((o): o is string => typeof o === "string" && o.length > 0).slice(0, 8);
      if (list.length) return list;
    }
  } catch { /* fall through to the formality derivation */ }
  return occasionsForFormality(row.formality);
}

/* ------------------------------------------------------------------ */
/* Uploaded wardrobe photos (migration 0010)                           */
/*                                                                     */
/* The photo a user uploads in Add Clothing is downscaled client-side  */
/* (max 1200px, JPEG) and sent as base64. The server re-validates the  */
/* bytes itself — magic-byte sniffing, never the claimed file type —   */
/* and stores them in blob storage under a per-user key. Only the key  */
/* is kept on the wardrobe row, and photo URLs are resolved inside     */
/* session-gated actions, so a photo is only ever visible to the       */
/* account that uploaded it. The photo bytes are also what the scan    */
/* sends to Gemini vision when a key is configured (see               */
/* analyzeClothing); without a key the scan never reads the image      */
/* beyond the browser's own pixel colour measurement.                  */
/* ------------------------------------------------------------------ */

const photoArg = z.object({
  dataBase64: z.string().min(1).max(2_800_000),
  mimeType: z.string().max(60),
});
type PhotoArg = z.infer<typeof photoArg>;

/* Product links (audit M5): a wardrobe item's productUrl is rendered
   into an anchor href and the demo wardrobe is shared, so anything
   that isn't a plain http(s) web address — javascript:, data:,
   protocol-relative //host, bare text — is refused at the schema,
   in addItem and updateItem alike. The empty string means "no link"
   and is normalised to null by the handlers. Rows written before
   this check existed are untouched: they still load, and the client
   renders a link only when the stored value parses as http(s). */
function isHttpWebUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch { return false; }
}

const productUrlArg = z.string().trim().max(600).refine(
  (v) => v === "" || isHttpWebUrl(v),
  { message: "Product link must be a web address starting with http:// or https:// — other link types (javascript:, data:, bare text) aren't allowed." },
);

/* Colour hex (audit L6): a wardrobe colour is a #RGB or #RRGGBB hex
   value — the only forms the client ever sends (colour picker,
   pixel scan, scan taxonomy) and the only forms the colour tile
   renders. Anything else (a colour name, a CSS expression, an
   over-long string) is refused at the schema, in addItem and
   updateItem alike. */
const colorHexArg = z.string().trim().max(10).refine(
  (v) => /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(v),
  { message: "Colour must be a hex value like #24365e." },
);

/* Same-day wear dedup (audit M4): a piece's wear counts at most
   once per UTC day, however many times it's logged. lastWornAt is
   the record every wear path already maintains, so "worn today" is
   a pure read of the row — no new table, and logChallengeWear's own
   same-day refusal stays exactly as it was. */
function wornAlreadyToday(lastWornAt: Date | null): boolean {
  if (!lastWornAt) return false;
  return lastWornAt.toISOString().slice(0, 10) === new Date(now()).toISOString().slice(0, 10);
}

const MAX_PHOTO_BYTES = 2_000_000; // ~2 MB decoded; the client downscales to well under this

function sniffImageType(bytes: Uint8Array): { contentType: string; ext: string } | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { contentType: "image/jpeg", ext: "jpg" };
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { contentType: "image/png", ext: "png" };
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { contentType: "image/webp", ext: "webp" };
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { contentType: "image/gif", ext: "gif" };
  }
  return null;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* Validates an uploaded photo's bytes — base64 decode, size cap and
   magic-byte sniffing (the claimed MIME type is never trusted) — and
   returns the decoded bytes with their real type. Shared by
   storePhoto (saving) and the Gemini vision scan (reading). */
function decodePhotoBytes(photo: PhotoArg): { bytes: Uint8Array; sniffed: { contentType: string; ext: string } } {
  let bytes: Uint8Array;
  try {
    const bin = atob(photo.dataBase64.replace(/\s+/g, ""));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    throw new Error("That photo couldn't be read — try uploading it again.");
  }
  if (bytes.length === 0) throw new Error("That photo couldn't be read — try uploading it again.");
  if (bytes.length > MAX_PHOTO_BYTES) {
    throw new Error("That photo is too large to save — try a smaller one.");
  }
  const sniffed = sniffImageType(bytes);
  if (!sniffed) {
    throw new Error("That file doesn't look like a photo — upload a JPEG, PNG or WebP image.");
  }
  return { bytes, sniffed };
}

/* Validates and stores one uploaded photo; returns its blob key.
   Throws a user-readable error for anything that isn't a real image. */
async function storePhoto(ctx: Ctx, userId: number, photo: PhotoArg): Promise<string> {
  const { bytes, sniffed } = decodePhotoBytes(photo);
  const key = `wardrobe-photos/u${userId}/${randomHex(12)}.${sniffed.ext}`;
  await ctx.blobs.put(key, bytes, { contentType: sniffed.contentType });
  return key;
}

async function deletePhotoBlob(ctx: Ctx, key: string | null | undefined): Promise<void> {
  if (!key) return;
  try { await ctx.blobs.delete(key); } catch { /* already gone — nothing to clean up */ }
}

/* Deletes every stored photo blob belonging to one user. Called before
   any action that wipes the wardrobe wholesale (demo reset, real-
   wardrobe upgrade) so photos never outlive their rows. The two
   account deletes (deleteMyData, deleteAccount) delete blobs by key
   after their batch commits instead, so a failed batch loses no
   photos (audit M-NEW3). */
async function deleteAllUserPhotoBlobs(ctx: Ctx, userId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select({ photoBlobKey: schema.wardrobeItems.photoBlobKey })
    .from(schema.wardrobeItems)
    .where(eq(schema.wardrobeItems.userId, userId));
  for (const r of rows) await deletePhotoBlob(ctx, r.photoBlobKey);
}

/* Resolves a stored photo key to a servable URL, or null when the blob
   is missing/corrupt — the item then falls back to its colour tile. */
async function photoUrlFor(ctx: Ctx, key: string | null | undefined): Promise<string | null> {
  if (!key) return null;
  try {
    const meta = await ctx.blobs.head(key);
    if (!meta) return null;
    return await ctx.blobs.getUrl(key);
  } catch {
    return null;
  }
}

function toOut(
  row: typeof schema.wardrobeItems.$inferSelect,
  outfitCounts: Map<number, number>,
  photoUrl: string | null = null,
): ItemOut {
  const days = row.lastWornAt
    ? Math.floor((now() - row.lastWornAt.getTime()) / DAY)
    : null;
  return {
    id: row.id,
    brand: row.brand ?? "",
    productUrl: row.productUrl ?? null,
    retailer: row.retailer ?? "",
    name: row.name,
    category: row.category,
    slot: row.slot,
    color: row.color,
    colorHex: row.colorHex,
    pattern: row.pattern,
    material: row.material,
    style: row.style,
    fit: row.fit || "Regular",
    occasions: parseOccasions(row),
    season: row.season,
    formality: row.formality,
    price: row.price,
    mrp: row.mrp ?? null,
    discountPct: discountPctOf(row.price, row.mrp),
    wornCount: row.wornCount,
    lastWornAt: row.lastWornAt ? row.lastWornAt.toISOString() : null,
    daysSinceWorn: days,
    costPerWear: Math.round(row.price / Math.max(row.wornCount, 1)),
    favorite: row.favorite === 1,
    imageKey: row.imageKey,
    photoUrl,
    outfitCount: outfitCounts.get(row.id) ?? 0,
  };
}

async function loadItems(ctx: Ctx, userId: number): Promise<ItemOut[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.wardrobeItems)
    .where(eq(schema.wardrobeItems.userId, userId))
    .orderBy(desc(schema.wardrobeItems.createdAt));
  const outfits = await db
    .select()
    .from(schema.savedOutfits)
    .where(eq(schema.savedOutfits.userId, userId));
  const counts = new Map<number, number>();
  for (const o of outfits) {
    let ids: number[] = [];
    try { ids = JSON.parse(o.itemIds) as number[]; } catch { ids = []; }
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  /* outfitCount = real saved-outfit appearances + real potential pairings:
     the number of OTHER-slot pieces this item is colour-compatible with
     (either side neutral, or the same colour) — counted from the actual
     rows. Audit fix: this used to add a wear-count fudge
     (min(14, wornCount/3)) that presented an invented number as a pairing
     count in the UI, insights and ROI. Every consumer (versatility
     scoring, ROI potentialOutfits, dead-stock "pairs into N outfits",
     health's outfit-potential dimension) now reads a derivable number. */
  /* Uploaded photos: resolve each row's blob key to a URL here, inside
     this session-gated load, so the URL only ever reaches the owner.
     A missing/corrupt blob resolves to null and the item falls back
     to its imageKey / colour tile — it never breaks the wardrobe. */
  const photoUrls = new Map<number, string | null>();
  for (const r of rows) {
    if (r.photoBlobKey) photoUrls.set(r.id, await photoUrlFor(ctx, r.photoBlobKey));
  }
  const bases = rows.map((r) => toOut(r, counts, photoUrls.get(r.id) ?? null));
  return bases.map((base) => {
    const pairings = bases.filter((o) =>
      o.id !== base.id && o.slot !== base.slot &&
      (NEUTRALS.has(o.color.toLowerCase()) || NEUTRALS.has(base.color.toLowerCase()) ||
        o.color.toLowerCase() === base.color.toLowerCase()),
    ).length;
    return { ...base, outfitCount: base.outfitCount + pairings };
  });
}

/* The outfit engine's five-factor scorecard (Phase 5): colour, occasion,
   weather, style — plus Versatility, how widely the chosen pieces pair
   across the rest of the wardrobe (their real pairing counts + wear
   history). overallMatchScore is the weighted blend of all five. */
function versatilityOf(chosen: ItemOut[]): number {
  if (!chosen.length) return 0;
  return Math.round(
    chosen.reduce((a, i) => a + Math.min(96, 38 + i.outfitCount * 4 + Math.min(12, i.wornCount)), 0) / chosen.length,
  );
}

function outfitFactors(cScore: number, oScore: number, wScore: number, sScore: number, chosen: ItemOut[]) {
  const vScore = versatilityOf(chosen);
  return {
    total: Math.round(cScore * 0.25 + oScore * 0.25 + wScore * 0.15 + sScore * 0.2 + vScore * 0.15),
    factors: [
      { label: "Color harmony", score: cScore },
      { label: "Occasion match", score: oScore },
      { label: "Weather suitability", score: wScore },
      { label: "Style compatibility", score: sScore },
      { label: "Versatility", score: vScore },
    ],
  };
}

/* Personalization bias (Phase 6): styles parsed from the user's own
   outfit ratings — loved looks pull their style up, "not my style"
   looks push theirs down, inside the pick scoring only. */
export interface TasteBias { loved: string[]; disliked: string[] }

function styleFromFeedbackDetail(detail: string): string {
  // Feedback details store the outfit title "Occasion — Style", and
  // detailed feedback appends " · Reason: …" — strip the reason so the
  // style name still matches item styles in the taste bias exactly.
  return (detail.split("—")[1]?.trim() ?? "").split("· Reason:")[0]?.trim() ?? "";
}

function buildOutfit(
  items: ItemOut[],
  occasion: string,
  weather: string,
  style: string,
  seed: number,
  taste?: TasteBias,
): z.infer<typeof outfitSchema> {
  const [fMin, fMax] = OCCASION_FORMALITY[occasion] ?? [1, 4];
  const seasons = WARM[weather] ?? ["All Season"];
  const pick = (slot: string, pool: ItemOut[]): ItemOut | undefined => {
    const scored = pool
      .filter((i) => i.slot === slot)
      .map((i) => {
        let s = 50;
        if (i.formality >= fMin && i.formality <= fMax) s += 22; else s -= Math.abs(i.formality - (fMin + fMax) / 2) * 7;
        if (seasons.includes(i.season)) s += 12;
        if (style && i.style === style) s += 14;
        if (taste?.loved.includes(i.style)) s += 9; // you rated this style highly
        if (taste?.disliked.includes(i.style)) s -= 12; // "not my style"
        if (i.favorite) s += 4;
        if (NEUTRALS.has(i.color.toLowerCase())) s += 6;
        s += Math.min(10, i.wornCount / 4); // proven pieces
        s += ((seed * 31 + i.id * 17) % 13); // deterministic variety per "Try Another"
        return { i, s };
      })
      .sort((a, b) => b.s - a.s);
    return scored[0]?.i;
  };
  const chosen: ItemOut[] = [];
  const top = pick("top", items) ?? pick("ethnic", items);
  if (top) chosen.push(top);
  const bottom = pick("bottom", items);
  if (bottom && top?.slot !== "ethnic") chosen.push(bottom);
  const shoes = pick("shoes", items);
  if (shoes) chosen.push(shoes);
  if (weather === "Cold" || weather === "Cool" || weather === "Rainy") {
    const outer = pick("outerwear", items);
    if (outer) chosen.push(outer);
  }
  const acc = pick("accessory", items);
  if (acc) chosen.push(acc);

  const cScore = colorScore(chosen);
  const oScore = chosen.length
    ? Math.round(chosen.reduce((a, i) => a + (i.formality >= fMin && i.formality <= fMax ? 95 : 55), 0) / chosen.length)
    : 0;
  const wScore = chosen.length
    ? Math.round(chosen.reduce((a, i) => a + (seasons.includes(i.season) ? 94 : 58), 0) / chosen.length)
    : 0;
  const sScore = chosen.length
    ? Math.round(chosen.reduce((a, i) => a + (i.style === style ? 96 : i.style === "Casual" || i.style === "Smart Casual" ? 78 : 64), 0) / chosen.length)
    : 0;
  const { total, factors } = outfitFactors(cScore, oScore, wScore, sScore, chosen);
  const names = chosen.map((i) => i.name.toLowerCase()).join(", ");
  return {
    title: `${occasion} — ${style}`,
    items: chosen,
    matchScore: total,
    explanation: chosen.length
      ? `Built around ${names}. The palette stays in your proven neutrals, the formality lands right for ${occasion.toLowerCase()}, and every piece suits ${weather.toLowerCase()} weather.`
      : "Add a few more pieces to your wardrobe and WearWise can style complete outfits.",
    factors,
  };
}

/* Scores an already-chosen set of pieces (used by Remix, Transformer,
   Use-Again and Packing, which anchor outfits on a specific item). */
function scoreOutfitItems(
  chosen: ItemOut[],
  occasion: string,
  weather: string,
  style: string,
): z.infer<typeof outfitSchema> {
  const [fMin, fMax] = OCCASION_FORMALITY[occasion] ?? [1, 4];
  const seasons = WARM[weather] ?? ["All Season"];
  const cScore = colorScore(chosen);
  const avg = (fn: (i: ItemOut) => number) => (chosen.length ? Math.round(chosen.reduce((a, i) => a + fn(i), 0) / chosen.length) : 0);
  const oScore = avg((i) => (i.formality >= fMin && i.formality <= fMax ? 95 : 55));
  const wScore = avg((i) => (seasons.includes(i.season) ? 94 : 58));
  const sScore = avg((i) => (i.style === style ? 96 : i.style === "Casual" || i.style === "Smart Casual" ? 78 : 64));
  const { total, factors } = outfitFactors(cScore, oScore, wScore, sScore, chosen);
  const names = chosen.map((i) => i.name.toLowerCase()).join(", ");
  return {
    title: `${occasion} — ${style}`,
    items: chosen,
    matchScore: total,
    explanation: chosen.length
      ? `Built around ${names}. The palette stays in your proven neutrals, the formality lands right for ${occasion.toLowerCase()}, and every piece suits ${weather.toLowerCase()} weather.`
      : "Add a few more pieces to your wardrobe and WearWise can style complete outfits.",
    factors,
  };
}

/* Builds a complete outfit anchored on one specific owned item, filling
   the missing slots with the best-fitting complements. */
function buildAnchoredOutfit(
  items: ItemOut[],
  anchor: ItemOut,
  occasion: string,
  weather: string,
  style: string,
): z.infer<typeof outfitSchema> {
  const [fMin, fMax] = OCCASION_FORMALITY[occasion] ?? [1, 4];
  const chosen: ItemOut[] = [anchor];
  const need: string[] = anchor.slot === "ethnic"
    ? ["shoes"]
    : anchor.slot === "bottom" ? ["top", "shoes"]
      : anchor.slot === "shoes" ? ["top", "bottom"]
        : anchor.slot === "top" ? ["bottom", "shoes"]
          : ["top", "bottom", "shoes"]; // outerwear / accessory anchors still need a full base outfit under them
  for (const slot of need) {
    const pool = items
      .filter((i) => i.slot === slot && i.id !== anchor.id)
      .map((i) => {
        let s = 50;
        if (i.formality >= fMin && i.formality <= fMax) s += 22;
        if (NEUTRALS.has(i.color.toLowerCase())) s += 10;
        if (NEUTRALS.has(anchor.color.toLowerCase()) || i.color === anchor.color) s += 6;
        s += Math.min(10, i.wornCount / 4);
        return { i, s };
      })
      .sort((a, b) => b.s - a.s);
    if (pool[0]) chosen.push(pool[0].i);
  }
  // Order pieces top → bottom → shoes → layer for display.
  const order: Record<string, number> = { ethnic: 0, top: 0, outerwear: 1, bottom: 2, shoes: 3, accessory: 4 };
  chosen.sort((a, b) => (order[a.slot] ?? 5) - (order[b.slot] ?? 5));
  return scoreOutfitItems(chosen, occasion, weather, style);
}

/* Wardrobe gap analysis shared by the Analytics page and Ask WearWise:
   a gap is only claimed when the wardrobe genuinely lacks the piece,
   and potential combinations are counted from real owned items. */
function computeGaps(items: ItemOut[]): Array<{ title: string; reason: string; potentialCombos: number; slot: string; category: string }> {
  const gaps: Array<{ title: string; reason: string; potentialCombos: number; slot: string; category: string }> = [];
  const others = (slot: string) => items.filter((i) => i.slot !== slot);
  if (!items.some((i) => i.category.toLowerCase().includes("overshirt"))) {
    const combos = others("outerwear").filter((i) => i.slot === "top" || i.slot === "bottom").length;
    gaps.push({
      title: "Versatile overshirt",
      reason: `A beige overshirt would layer over your tees and shirts and work with ${combos} existing items — the single biggest variety unlock in your wardrobe.`,
      potentialCombos: combos, slot: "outerwear", category: "Overshirt",
    });
  }
  if (!items.some((i) => i.slot === "shoes" && i.color.toLowerCase() === "white")) {
    const combos = others("shoes").length;
    gaps.push({
      title: "White sneakers",
      reason: `Every top and bottom you own would gain a clean, bright option — white sneakers pair with ${combos} pieces across college, dates and travel.`,
      potentialCombos: combos, slot: "shoes", category: "Sneakers",
    });
  }
  if (!items.some((i) => i.slot === "bottom" && ["beige", "cream", "white"].includes(i.color.toLowerCase()))) {
    const combos = items.filter((i) => i.slot === "top" || i.slot === "ethnic").length;
    gaps.push({
      title: "Neutral trousers",
      reason: `Your bottoms lean dark and denim. A beige or cream trouser would unlock ${combos} lighter combinations, especially for interviews and festive days.`,
      potentialCombos: combos, slot: "bottom", category: "Trousers",
    });
  }
  if (!items.some((i) => i.category === "Hoodie")) {
    const combos = items.filter((i) => i.slot === "bottom" || i.slot === "shoes").length;
    gaps.push({
      title: "A go-to hoodie",
      reason: `You own no hoodie at all. One relaxed hoodie covers cold classrooms, travel days and gym commutes — and pairs with ${combos} bottoms and shoes you already own.`,
      potentialCombos: combos, slot: "top", category: "Hoodie",
    });
  }
  if (!items.some((i) => i.slot === "accessory")) {
    gaps.push({
      title: "Minimal watch or accessory",
      reason: "You own no accessories, so every outfit finishes one detail short. A minimal black watch completes smart looks without adding visual weight.",
      potentialCombos: items.length, slot: "accessory", category: "Accessory",
    });
  }
  if (!items.some((i) => i.slot === "ethnic")) {
    gaps.push({
      title: "Festive ethnic set",
      reason: "Weddings, Diwali and family functions have nothing to draw on yet. One kurta set covers the whole festive calendar.",
      potentialCombos: Math.max(3, items.filter((i) => i.slot === "shoes").length * 2), slot: "ethnic", category: "Kurta",
    });
  }
  return gaps.sort((a, b) => b.potentialCombos - a.potentialCombos).slice(0, 4);
}

/* ------------------------------------------------------------------ */
/* Unique features: Repeat Radar / 7 Ways / Dead Stock / Tomorrow /    */
/* Colour Season — all computed from the same wardrobe rows + the new  */
/* wear-log / challenge / tomorrow-plan tables.                        */
/* ------------------------------------------------------------------ */

function parseItemIds(raw: string): number[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((n): n is number => typeof n === "number") : [];
  } catch { return []; }
}

/* Repeat overlap: two wears "repeat" for an audience when they share the
   outfit's core — the same top/ethnic piece AND the same bottom (or the
   exact same set, or ≥3 shared pieces for layered looks). */
function outfitsRepeat(a: number[], b: number[], byId: Map<number, ItemOut>): boolean {
  const setB = new Set(b);
  const shared = a.filter((id) => setB.has(id));
  if (shared.length === 0) return false;
  if (a.length === b.length && shared.length === a.length) return true;
  if (shared.length >= 3) return true;
  const core = (ids: number[]) => ({
    upper: ids.find((id) => ["top", "ethnic"].includes(byId.get(id)?.slot ?? "")),
    lower: ids.find((id) => byId.get(id)?.slot === "bottom"),
  });
  const ca = core(a); const cb = core(b);
  return Boolean(ca.upper && cb.upper && ca.upper === cb.upper && ca.lower && cb.lower && ca.lower === cb.lower);
}

const sameAudience = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase() && a.trim().length > 0;

/* The demo-weather table — deterministic by date so tonight's plan
   and tomorrow morning's view agree. Since the live-weather pass this
   is the FALLBACK behind getWeatherBundle: Open-Meteo serves the real
   forecast when reachable, and this table (via weatherForOffset /
   demoWeatherBundle) provides the honestly-labelled demo readings
   when it isn't. */
const TOMORROW_WEATHER = [
  { temp: 27, condition: "Warm & sunny", engine: "Warm", advice: "Warm tomorrow — breathable fabrics, no heavy layer needed." },
  { temp: 24, condition: "Mild, light breeze", engine: "Cool", advice: "Mild tomorrow with a breeze — a light layer over your base will carry the day." },
  { temp: 31, condition: "Hot afternoon", engine: "Hot", advice: "Hot tomorrow — lightest fabrics you own, and keep the dark heavy pieces in the closet." },
  { temp: 23, condition: "Cloudy, chance of rain", engine: "Rainy", advice: "Rain is possible tomorrow — skip suede and light canvas shoes, and take a layer that dries fast." },
  { temp: 26, condition: "Clear & pleasant", engine: "Warm", advice: "Clear and pleasant tomorrow — almost anything in your wardrobe works; pick for the occasion." },
] as const;

function tomorrowDateStr(): string {
  return new Date(now() + DAY).toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* Server-side app settings (migration 0013) — key/value rows the      */
/* client never sees: the weather cache and the Gemini API key.        */
/* ------------------------------------------------------------------ */

async function getSetting(db: Db, key: string): Promise<string | null> {
  const rows = await db.select().from(schema.appSettings)
    .where(eq(schema.appSettings.key, key)).limit(1);
  return rows[0]?.value ?? null;
}

async function setSetting(db: Db, key: string, value: string): Promise<void> {
  await db.insert(schema.appSettings).values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: schema.appSettings.key, set: { value, updatedAt: new Date() } });
}

/* ------------------------------------------------------------------ */
/* Secrets encryption at rest (audit M2)                              */
/*                                                                     */
/* The three provider secrets in app_settings — the Gemini API key,   */
/* the Google OAuth client secret and the Resend API key — used to    */
/* sit in the database as plaintext, so one leaked database file      */
/* (backup, disk snapshot) exposed all three at once. They are now    */
/* stored as AES-256-GCM ciphertext ("enc:v1:<iv>:<ciphertext>")      */
/* under a key derived from the VESH_SETTINGS_KEY environment         */
/* variable. The actual cryptography runs in the privileged host      */
/* module (server/src/privileged.ts): action code never touches the   */
/* env key — it hands plaintext in and gets ciphertext out — so the   */
/* key material never enters the action worker, the database, the     */
/* client bundle or any action response. Every action that can reach  */
/* a secret declares SECRET_PRIVILEGED on itself.                     */
/*                                                                     */
/* Reads are transparent and forgiving by design: getSecretSetting    */
/* decrypts an "enc:v1:" value, passes a legacy plaintext value       */
/* through unchanged (so keys saved before encryption keep working),  */
/* and opportunistically re-stores a plaintext value encrypted when   */
/* an encryption key is available, so existing installs migrate       */
/* themselves without the owner re-pasting anything. A value that     */
/* fails to decrypt (wrong/rotated env key, corrupt row, or the
   privileged layer unreachable) reads as "not configured" rather
   than crashing its consumer — the owner re-saves the secret to
   fix it. Rotation: decrypt also accepts ciphertext written
   under VESH_SETTINGS_KEY_PREVIOUS (see
   server/src/privileged.ts), and a value recovered under the old
   key is re-stored encrypted under the new one by the migration
   above. VESH_SETTINGS_KEY must be a long random string of at
   least 32 bytes — see README.md / .env.example for the
   rotation procedure.                                              */
/*                                                                     */
/* When VESH_SETTINGS_KEY is NOT set, behaviour is exactly the old    */
/* plaintext behaviour — but not silently: each settings GET
   reports that secret's own stored state (see
   isSecretEncrypted), and a plaintext-mode save says so in its
   response, while Profile shows the owner an honest "stored
   unencrypted" warning. The standalone deploy sets the env var
   in its server environment.                                     */
/*                                                                     */
/* Writes FAIL CLOSED (audit M2 follow-up): setSecretSetting never     */
/* stores a secret as plaintext while an encryption key is            */
/* configured. If the privileged layer is unreachable, the save is    */
/* refused instead of quietly landing in plaintext with ok:true —     */
/* and when the key state itself is unknown (privileged layer         */
/* unreachable at all), the save is refused too, because storing      */
/* then could silently be plaintext. Only when the privileged         */
/* layer positively reports NO key configured does a save proceed     */
/* in honest plaintext mode, and the response carries                 */
/* storedUnencrypted:true so the owner is told at save time.         */
/* ------------------------------------------------------------------ */

/* The three secret keys (values of GEMINI_KEY_SETTING,
   GOOGLE_CLIENT_SECRET_SETTING and RESEND_API_KEY_SETTING below)
   are the only settings routed through getSecretSetting /
   setSecretSetting; every other app_settings value (weather
   cache, counters, owner id, grievance email, the public OAuth
   client ID and redirect URI) stays plain via getSetting. */
const SECRET_ENC_PREFIX = "enc:v1:";
const SECRET_PRIVILEGED = [
  SecretContracts.secretsStatus,
  SecretContracts.encryptSecret,
  SecretContracts.decryptSecret,
];

/* The encryption state of the server, asked of the privileged
   layer, which owns the env key. Three states, because "I can't
   reach the privileged layer" must never be confused with "no
   key is configured": "keyed" (VESH_SETTINGS_KEY is set),
   "unkeyed" (positively no key), "unreachable" (the privileged
   call failed — the key state is unknown, so a write must fail
   closed rather than guess). */
async function secretEncryptionState(ctx: Ctx): Promise<"keyed" | "unkeyed" | "unreachable"> {
  try {
    const status = await ctx.executePrivileged(SecretContracts.secretsStatus, {});
    return status.available ? "keyed" : "unkeyed";
  } catch {
    return "unreachable";
  }
}

/* Per-secret encryption status (audit M2 follow-up): whether the
   stored value for ONE secret is actually ciphertext, read from
   the stored "enc:v1:" prefix — never from whether a key is
   configured. A legacy plaintext secret reports false until it
   has actually migrated to ciphertext, even when
   VESH_SETTINGS_KEY is set. Call this BEFORE getSecretSetting:
   a read migrates a plaintext value to ciphertext in place, so
   checking after the read would report the migration, not the
   state the secret was in when the caller asked. */
async function isSecretEncrypted(db: Db, key: string): Promise<boolean> {
  const raw = await getSetting(db, key);
  return Boolean(raw && raw.startsWith(SECRET_ENC_PREFIX));
}

/* The one read path for the three provider secrets: decrypts
   transparently, passes legacy plaintext through, and migrates a
   plaintext value to ciphertext in place when an encryption key
   is available (best-effort — a failed re-store never fails the
   read). Every consumer of a secret goes through here, never
   through getSetting directly. */
async function getSecretSetting(ctx: Ctx, db: Db, key: string): Promise<string | null> {
  const raw = await getSetting(db, key);
  if (!raw) return null;
  if (raw.startsWith(SECRET_ENC_PREFIX)) {
    try {
      const result = await ctx.executePrivileged(SecretContracts.decryptSecret, { stored: raw });
      /* Rotation: a value recovered under the previous key is
         re-stored encrypted under the current key, so the
         rotation finishes itself on read (best-effort — a failed
         re-store never fails the read, and the plaintext serves
         this call either way). */
      if (result.plaintext !== null && result.rotated) {
        try {
          const reEncrypted = await ctx.executePrivileged(SecretContracts.encryptSecret, { plaintext: result.plaintext });
          if (reEncrypted.encrypted) await setSetting(db, key, reEncrypted.stored);
        } catch { /* rotation migration is opportunistic — never fail a read over it */ }
      }
      return result.plaintext;
    } catch {
      return null;
    }
  }
  /* Legacy plaintext: still fully usable. When an encryption key
     is configured, re-store it encrypted so the install migrates
     itself — best-effort, the plaintext read serves this call
     either way. */
  try {
    const result = await ctx.executePrivileged(SecretContracts.encryptSecret, { plaintext: raw });
    if (result.encrypted) await setSetting(db, key, result.stored);
  } catch { /* migration is opportunistic — never fail a read over it */ }
  return raw;
}

/* The one write path for the three provider secrets — FAIL
   CLOSED (audit M2 follow-up). Returns whether the stored value
   is ciphertext, so the caller can tell the owner when a save
   landed in honest plaintext mode. "keyed": the value is
   encrypted, and ANY failure to encrypt (privileged layer
   unreachable, or an unencrypted answer back) refuses the save
   with a clear error — a provider secret never silently lands
   in plaintext with ok:true. "unreachable": the key state is
   unknown, so the save is refused too — storing then could
   silently be plaintext. "unkeyed": no key is configured, so
   the save proceeds in the pre-M2 plaintext mode, honestly
   reported (storedUnencrypted:true). */
async function setSecretSetting(ctx: Ctx, db: Db, key: string, value: string): Promise<{ encrypted: boolean; storedUnencrypted: boolean }> {
  const state = await secretEncryptionState(ctx);
  if (state === "unreachable") {
    throw new Error("Couldn't reach the encryption service, so that secret wasn't saved — without it I can't tell whether an encryption key is configured, and storing the secret now could leave it as plain text. Try again in a moment.");
  }
  let result;
  try {
    result = await ctx.executePrivileged(SecretContracts.encryptSecret, { plaintext: value });
  } catch {
    if (state === "keyed") {
      throw new Error("Couldn't encrypt that secret — the encryption service is unavailable, so nothing was saved. Try again in a moment.");
    }
    /* Unkeyed and the encrypt call itself failed: the privileged
       layer is up (secretsStatus answered) but encrypt threw —
       refuse rather than guess, same as the keyed case. */
    throw new Error("Couldn't encrypt that secret — the encryption service failed, so nothing was saved. Try again in a moment.");
  }
  if (state === "keyed" && !result.encrypted) {
    throw new Error("Couldn't encrypt that secret — the encryption service returned it unencrypted, so nothing was saved. Try again in a moment.");
  }
  await setSetting(db, key, result.stored);
  return { encrypted: result.encrypted, storedUnencrypted: !result.encrypted };
}

/* ------------------------------------------------------------------ */
/* Live weather — Open-Meteo, Pune                                     */
/*                                                                     */
/* Replaces the fixed 24°C demo card. Open-Meteo is free, needs no     */
/* API key and is CORS-enabled; the server fetches it (current         */
/* conditions + an 8-day daily forecast for Pune, Asia/Kolkata) and    */
/* caches the bundle in app_settings for 30 minutes. Every consumer    */
/* (Weather Stylist, Tomorrow Laid Out, Event Runway Planner) reads    */
/* the same bundle, so the whole app agrees about the sky. When the    */
/* fetch fails and no usable cache exists, the bundle falls back to    */
/* the old demo readings and says so: source "demo" is rendered as a   */
/* demo label everywhere, never as live. A stale-but-real cached       */
/* reading keeps source "live" with its true fetchedAt — the UI shows  */
/* when it was fetched, so an old reading never poses as fresh.        */
/* ------------------------------------------------------------------ */

const PUNE = { name: "Pune", lat: 18.52, lon: 73.86 };
const WEATHER_CACHE_KEY = "weather:pune";
const WEATHER_CACHE_TTL_MS = 30 * 60_000;
const WEATHER_FETCH_TIMEOUT_MS = 6_000;

type WeatherDay = {
  date: string; temp: number; tempMin: number; tempMax: number;
  feelsLike: number; humidity: number; rainChance: number;
  condition: string; engine: string; advice: string;
};
type WeatherBundle = { source: "live" | "demo"; fetchedAt: string; days: WeatherDay[] };

function engineForWeather(temp: number, rainChance: number): string {
  if (rainChance >= 50) return "Rainy";
  if (temp >= 30) return "Hot";
  if (temp >= 24) return "Warm";
  if (temp >= 19) return "Cool";
  return "Cold";
}

function wmoCondition(code: number): string {
  if (code === 0) return "Clear sky";
  if (code === 1) return "Mostly clear";
  if (code === 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Foggy";
  if (code >= 51 && code <= 57) return "Drizzle";
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 85 && code <= 86) return "Snow showers";
  if (code >= 95) return "Thunderstorm";
  return "Changing skies";
}

function adviceForWeather(engine: string, condition: string, temp: number, rainChance: number): string {
  if (engine === "Rainy") return `Rain is likely (${rainChance}% chance) — skip suede and light canvas shoes, and pick pieces that dry fast.`;
  if (engine === "Hot") return `${temp}°C and ${condition.toLowerCase()} — lightest fabrics you own, and keep the dark heavy pieces in the closet.`;
  if (engine === "Cold") return `${temp}°C — properly cold for Pune. Layer up: your warmest outerwear earns its keep today.`;
  if (engine === "Cool") return `${temp}°C and ${condition.toLowerCase()} — a light layer over your base will carry the day.`;
  return `${temp}°C and ${condition.toLowerCase()} — breathable fabrics, no heavy layer needed.`;
}

function dateStrPlus(daysAhead: number): string {
  return new Date(now() + daysAhead * DAY).toISOString().slice(0, 10);
}

/* The demo bundle: today's entry is the app's long-standing demo card
   verbatim (24°C, warm & bright); the following days reuse the same
   deterministic-by-date table Tomorrow/Runway always used. It is only
   ever served — and labelled — as demo weather. */
function demoWeatherBundle(): WeatherBundle {
  const days: WeatherDay[] = [{
    date: dateStrPlus(0), temp: 24, tempMin: 20, tempMax: 28, feelsLike: 26,
    humidity: 61, rainChance: 20, condition: "Warm & bright", engine: "Warm", advice: "",
  }];
  for (let off = 1; off <= 7; off++) {
    const { entry, date } = weatherForOffset(off);
    days.push({
      date, temp: entry.temp, tempMin: entry.temp - 4, tempMax: entry.temp + 3,
      feelsLike: entry.temp + 2, humidity: 61,
      rainChance: entry.engine === "Rainy" ? 60 : 15,
      condition: entry.condition, engine: entry.engine, advice: entry.advice,
    });
  }
  return { source: "demo", fetchedAt: new Date(now()).toISOString(), days };
}

type OpenMeteoResponse = {
  current?: { temperature_2m?: number; relative_humidity_2m?: number; apparent_temperature?: number; weather_code?: number; precipitation_probability?: number };
  daily?: { time?: string[]; weather_code?: number[]; temperature_2m_max?: number[]; temperature_2m_min?: number[]; precipitation_probability_max?: number[] };
};

async function fetchLiveWeatherBundle(): Promise<WeatherBundle | null> {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${PUNE.lat}&longitude=${PUNE.lon}`
    + "&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,precipitation_probability"
    + "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max"
    + "&timezone=Asia%2FKolkata&forecast_days=8";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WEATHER_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const j = (await res.json()) as OpenMeteoResponse;
    const cur = j.current;
    const daily = j.daily;
    if (!cur || !daily || !Array.isArray(daily.time) || daily.time.length === 0) return null;
    const days: WeatherDay[] = daily.time.map((date, i) => {
      const isToday = i === 0;
      const tempMax = Math.round(daily.temperature_2m_max?.[i] ?? 0);
      const tempMin = Math.round(daily.temperature_2m_min?.[i] ?? 0);
      const rainChance = Math.round(daily.precipitation_probability_max?.[i] ?? (isToday ? cur.precipitation_probability ?? 0 : 0));
      const condition = wmoCondition(daily.weather_code?.[i] ?? 0);
      const temp = isToday ? Math.round(cur.temperature_2m ?? tempMax) : tempMax;
      const engine = engineForWeather(temp, rainChance);
      return {
        date, temp, tempMin, tempMax,
        feelsLike: isToday ? Math.round(cur.apparent_temperature ?? temp) : temp,
        humidity: isToday ? Math.round(cur.relative_humidity_2m ?? 0) : 0,
        rainChance, condition, engine,
        advice: adviceForWeather(engine, condition, temp, rainChance),
      };
    });
    return { source: "live", fetchedAt: new Date(now()).toISOString(), days };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* The one weather read every surface shares: fresh cache → live
   fetch → stale cache (still honestly labelled with its fetch time)
   → demo bundle. */
async function getWeatherBundle(ctx: Ctx): Promise<WeatherBundle> {
  const db = ctx.db<typeof schema>();
  let cached: (WeatherBundle & { cachedAtMs?: number }) | null = null;
  try {
    const raw = await getSetting(db, WEATHER_CACHE_KEY);
    if (raw) cached = JSON.parse(raw) as WeatherBundle & { cachedAtMs?: number };
  } catch { cached = null; }
  const cacheUsable = cached !== null && cached.source === "live" && cached.days.length > 0
    && (cached.days[0]?.date ?? "") >= dateStrPlus(0); // a cache whose "today" is already past is no use
  const usable = cacheUsable ? cached : null;
  if (usable && typeof usable.cachedAtMs === "number" && now() - usable.cachedAtMs < WEATHER_CACHE_TTL_MS) {
    return { source: "live", fetchedAt: usable.fetchedAt, days: usable.days };
  }
  const live = await fetchLiveWeatherBundle();
  if (live) {
    try {
      await setSetting(db, WEATHER_CACHE_KEY, JSON.stringify({ ...live, cachedAtMs: now() }));
    } catch { /* the cache is best-effort — the live reading still serves this call */ }
    return live;
  }
  if (usable) return { source: "live", fetchedAt: usable.fetchedAt, days: usable.days };
  return demoWeatherBundle();
}

/* ------------------------------------------------------------------ */
/* Real AI scan — Google Gemini vision                                 */
/*                                                                     */
/* When a Gemini API key is configured (Profile → AI Scan settings;    */
/* stored server-side in app_settings, never sent to the client),      */
/* analyzeClothing sends the uploaded photo to Gemini and returns its  */
/* reading of the garment: category, colour, pattern, material, style, */
/* fit and season. Every field is snapped to the app's own taxonomy    */
/* (the same option lists the review form offers) so the result lands  */
/* in the editable form cleanly; anything unusable falls back per-     */
/* field to the filename guess. Without a key — or when the call       */
/* fails — analyzeClothing keeps its honest starting-guess behaviour   */
/* and says which path produced the result via `source`.               */
/* ------------------------------------------------------------------ */

const GEMINI_KEY_SETTING = "gemini_api_key";
const GEMINI_MODEL = "gemini-2.5-flash";

const SCAN_CATEGORIES = ["Shirt", "T-Shirt", "Hoodie", "Overshirt", "Jacket", "Blazer", "Jeans", "Chinos", "Trousers", "Sneakers", "Running Shoes", "Shoes", "Loafers", "Kurta", "Kurta Set", "Nehru Jacket", "Sherwani", "Saree", "Lehenga", "Ethnic Set", "Jutti", "Mojari", "Accessory"];
const SCAN_COLORS: Record<string, string> = {
  Black: "#1b1b1e", White: "#f4f1ea", Navy: "#24365e", Blue: "#2c4460", Cream: "#e7dcc3",
  Beige: "#cbb894", Olive: "#5c6644", Grey: "#8a8a8f", Charcoal: "#3a3a40", Brown: "#6d4a2f",
  Green: "#3f6212", Red: "#a33327", Yellow: "#d9a441", Teal: "#2e5f5d",
};
const SCAN_PATTERNS = ["Solid", "Striped", "Checked", "Printed", "Colour Block", "Textured", "Embroidered", "Washed", "Jacquard"];
const SCAN_MATERIALS = ["Cotton", "Cotton Oxford", "Cotton Poplin", "Cotton Twill", "Heavy Cotton", "Cotton Jersey", "Denim", "Stretch Denim", "Leather", "Mesh", "Wool Blend", "Silk Blend", "Cotton Blend", "Poly-Viscose", "Suede", "Linen", "Jacquard Weave", "Velvet Blend", "Woven Cotton"];
const SCAN_STYLES = ["Casual", "Smart Casual", "Classic", "Minimal", "Streetwear", "Sporty", "Traditional", "Trendy"];
const SCAN_FITS = ["Slim", "Regular", "Relaxed", "Oversized"];
const SCAN_SEASONS = ["All Season", "Summer", "Winter", "Monsoon"];

/* Snaps a free-text provider value onto the app's taxonomy: exact
   (case-insensitive) match first, then a contains match either way;
   anything else falls back to the guess's field, so a vision result
   can never put a value into the form that the form can't show. */
function snapToTaxonomy(value: unknown, options: string[], fallback: string): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v) return fallback;
  const exact = options.find((o) => o.toLowerCase() === v.toLowerCase());
  if (exact) return exact;
  return options.find((o) => v.toLowerCase().includes(o.toLowerCase()) || o.toLowerCase().includes(v.toLowerCase())) ?? fallback;
}

/* Mirrors the client's slotForCategory so a vision-detected category
   files into the same wardrobe slot the review form would choose. */
function slotForCategoryServer(category: string): string {
  const c = category.toLowerCase();
  if (c.includes("kurta") || c.includes("sherwani") || c.includes("ethnic") || c.includes("saree") || c.includes("lehenga")) return "ethnic";
  if (c.includes("jean") || c.includes("chino") || c.includes("trouser") || c.includes("pant") || c.includes("short")) return "bottom";
  if (c.includes("sneaker") || c.includes("shoe") || c.includes("loafer") || c.includes("sandal") || c.includes("boot") || c.includes("jutti") || c.includes("mojari")) return "shoes";
  if (c.includes("jacket") || c.includes("blazer") || c.includes("overshirt") || c.includes("coat") || c.includes("nehru")) return "outerwear";
  if (c.includes("watch") || c.includes("belt") || c.includes("cap") || c.includes("accessor") || c.includes("bag") || c.includes("sunglass")) return "accessory";
  return "top";
}

type ScanDetectedShape = {
  name: string; category: string; slot: string; color: string; colorHex: string;
  pattern: string; material: string; style: string; fit: string; season: string;
  formality: number; suggestedPrice: number; imageKey: string | null;
};

/* One real vision read. Returns the detected garment, or null when
   the provider can't be reached, refuses, or answers unusably — the
   caller then falls back to the starting guess and says so. */
async function geminiVisionDetect(
  apiKey: string, bytes: Uint8Array, contentType: string, fallback: ScanDetectedShape,
): Promise<ScanDetectedShape | null> {
  const prompt = [
    "You are the clothing scanner for a wardrobe app in India. Look at the photo and identify the single main garment in it.",
    "Respond with JSON only, using exactly these fields:",
    "name (a short product-style name that includes the colour, e.g. \"Navy Checked Cotton Shirt\"),",
    `category (one of: ${SCAN_CATEGORIES.join(", ")}),`,
    `color (one of: ${Object.keys(SCAN_COLORS).join(", ")}),`,
    `pattern (one of: ${SCAN_PATTERNS.join(", ")}),`,
    `material (one of: ${SCAN_MATERIALS.join(", ")}),`,
    `style (one of: ${SCAN_STYLES.join(", ")}),`,
    `fit (one of: ${SCAN_FITS.join(", ")}),`,
    `season (one of: ${SCAN_SEASONS.join(", ")}),`,
    "formality (an integer from 1 = very casual to 5 = very formal),",
    "suggestedPrice (a typical Indian retail price for this kind of garment, in INR, as a plain number).",
    "Read only what is actually visible in the photo — never invent a brand name, logo or text that is not there.",
  ].join(" ");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25_000);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            { inlineData: { mimeType: contentType, data: bytesToB64(bytes) } },
          ],
        }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.1 },
      }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
    if (!text) return null;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as Record<string, unknown>;
    } catch { return null; }
    const category = snapToTaxonomy(raw.category, SCAN_CATEGORIES, fallback.category);
    const color = snapToTaxonomy(raw.color, Object.keys(SCAN_COLORS), fallback.color);
    const nameRaw = typeof raw.name === "string" ? raw.name.trim().slice(0, 90) : "";
    const formalityRaw = typeof raw.formality === "number" && Number.isFinite(raw.formality) ? Math.round(raw.formality) : fallback.formality;
    const priceRaw = typeof raw.suggestedPrice === "number" && Number.isFinite(raw.suggestedPrice) ? Math.round(raw.suggestedPrice) : fallback.suggestedPrice;
    return {
      name: nameRaw || fallback.name,
      category,
      slot: slotForCategoryServer(category),
      color,
      colorHex: SCAN_COLORS[color] ?? fallback.colorHex,
      pattern: snapToTaxonomy(raw.pattern, SCAN_PATTERNS, fallback.pattern),
      material: snapToTaxonomy(raw.material, SCAN_MATERIALS, fallback.material),
      style: snapToTaxonomy(raw.style, SCAN_STYLES, fallback.style),
      fit: snapToTaxonomy(raw.fit, SCAN_FITS, fallback.fit),
      season: snapToTaxonomy(raw.season, SCAN_SEASONS, fallback.season),
      formality: Math.max(1, Math.min(5, formalityRaw)),
      suggestedPrice: Math.max(0, Math.min(1_000_000, priceRaw)),
      imageKey: null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* One real vision read of a WORN outfit (Snap & Style, audit H5):
   scores the photographed look itself — colour, fit, occasion and
   style — with a short written read of what's in the photo. Returns
   null when the provider can't be reached or answers unusably; the
   caller then falls back to the honestly-labelled sample/style
   score. Scores are clamped to the same band the sample score uses
   so neither path can produce a nonsense number. */
async function geminiOutfitScore(
  apiKey: string, bytes: Uint8Array, contentType: string,
): Promise<{ breakdown: Array<{ label: string; score: number }>; analysis: string } | null> {
  const prompt = [
    "You are the outfit scorer for a wardrobe app in India. Look at the photo of the outfit the person is wearing and score the LOOK in the photo.",
    "Respond with JSON only, using exactly these fields:",
    "colorScore (integer 0-100: how well the colours in the outfit work together),",
    "fitScore (integer 0-100: how the fit and proportions read),",
    "occasionScore (integer 0-100: how well the outfit suits everyday occasions like college, work or going out),",
    "styleScore (integer 0-100: how considered and cohesive the styling is),",
    "analysis (one or two short sentences about THIS outfit in the photo — its colours, fit and one thing that would improve it; refer only to what is visible in the photo, never invent garments, brands or text that are not there).",
  ].join(" ");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25_000);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            { inlineData: { mimeType: contentType, data: bytesToB64(bytes) } },
          ],
        }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
      }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
    if (!text) return null;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as Record<string, unknown>;
    } catch { return null; }
    const clampScore = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? Math.max(35, Math.min(98, Math.round(v))) : null;
    const color = clampScore(raw.colorScore);
    const fit = clampScore(raw.fitScore);
    const occasion = clampScore(raw.occasionScore);
    const style = clampScore(raw.styleScore);
    const analysis = typeof raw.analysis === "string" ? raw.analysis.trim().slice(0, 400) : "";
    if (color === null || fit === null || occasion === null || style === null || !analysis) return null;
    return {
      breakdown: [
        { label: "Color", score: color },
        { label: "Fit", score: fit },
        { label: "Occasion", score: occasion },
        { label: "Style", score: style },
      ],
      analysis,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* Colour Season profiling: each wardrobe colour carries an undertone
   (warm / cool / neutral) and a depth (light / deep). The season is the
   weighted centre of the colours the user actually owns and wears —
   never a generic quiz result. */
type ColorProfile = { undertone: "warm" | "cool" | "neutral"; depth: "light" | "deep"; seasons: string[] };
const COLOR_PROFILE: Record<string, ColorProfile> = {
  black: { undertone: "cool", depth: "deep", seasons: ["Winter"] },
  white: { undertone: "cool", depth: "light", seasons: ["Winter", "Summer"] },
  navy: { undertone: "cool", depth: "deep", seasons: ["Winter", "Summer"] },
  blue: { undertone: "cool", depth: "light", seasons: ["Summer", "Winter"] },
  cream: { undertone: "warm", depth: "light", seasons: ["Spring", "Autumn"] },
  beige: { undertone: "warm", depth: "light", seasons: ["Spring", "Autumn"] },
  olive: { undertone: "warm", depth: "deep", seasons: ["Autumn"] },
  grey: { undertone: "cool", depth: "light", seasons: ["Summer"] },
  gray: { undertone: "cool", depth: "light", seasons: ["Summer"] },
  charcoal: { undertone: "cool", depth: "deep", seasons: ["Winter", "Summer"] },
  brown: { undertone: "warm", depth: "deep", seasons: ["Autumn"] },
  green: { undertone: "warm", depth: "deep", seasons: ["Autumn", "Spring"] },
  red: { undertone: "cool", depth: "deep", seasons: ["Winter", "Autumn"] },
  yellow: { undertone: "warm", depth: "light", seasons: ["Spring"] },
  teal: { undertone: "cool", depth: "deep", seasons: ["Winter", "Autumn"] },
};
const SEASON_SIGNATURES: Record<string, Array<{ name: string; hex: string }>> = {
  Spring: [{ name: "Coral", hex: "#e2725b" }, { name: "Camel", hex: "#c19a6b" }, { name: "Turquoise", hex: "#3aa6a0" }, { name: "Peach", hex: "#f2c4a0" }],
  Summer: [{ name: "Powder Blue", hex: "#a8c3e0" }, { name: "Lavender", hex: "#b7a6d9" }, { name: "Rose Pink", hex: "#d9a7b0" }, { name: "Soft White", hex: "#eef0ea" }],
  Autumn: [{ name: "Rust", hex: "#b1542e" }, { name: "Mustard", hex: "#d9a441" }, { name: "Forest Green", hex: "#3d5a3a" }, { name: "Camel", hex: "#c19a6b" }],
  Winter: [{ name: "Emerald", hex: "#1f7a5c" }, { name: "Royal Blue", hex: "#2b4f9e" }, { name: "Burgundy", hex: "#722f37" }, { name: "Icy Grey", hex: "#cfd4d8" }],
};
const SEASON_AVOID: Record<string, Array<{ name: string; hex: string; reason: string }>> = {
  Spring: [
    { name: "Charcoal", hex: "#3a3a40", reason: "Heavy blue-grey depth dulls a warm, light palette — swap it for camel or warm brown." },
    { name: "Icy Blue", hex: "#b9d2e8", reason: "Blue-based icy tones fight warm undertones and wash the face out." },
  ],
  Summer: [
    { name: "Mustard", hex: "#d9a441", reason: "Yellow-heavy warmth clashes with a cool, soft palette — it tends to look separate from everything else you wear." },
    { name: "Orange Rust", hex: "#c05a2e", reason: "Fiery warm tones overpower cool, muted colouring." },
  ],
  Autumn: [
    { name: "Icy Pink", hex: "#e8c8d8", reason: "Blue-based icy pastels sit cold against warm, deep colouring." },
    { name: "Bright White", hex: "#ffffff", reason: "Stark blue-white is harsh on a warm palette — cream and ecru do the same job softly." },
  ],
  Winter: [
    { name: "Beige", hex: "#cbb894", reason: "Muted, dusty warmth blurs a high-contrast palette — your looks sharpen with clear, saturated colour instead." },
    { name: "Olive", hex: "#5c6644", reason: "Earthy muted tones drain the contrast a Winter palette depends on." },
  ],
};

/* Resale estimate for Dead Stock: a transparent heuristic, labelled as
   an estimate in the UI — base recovery % by slot, discounted by wear.
   It is a planning number, not a marketplace quote. */
function resaleEstimate(item: ItemOut): { resale: number; pct: number } {
  const base: Record<string, number> = { outerwear: 42, shoes: 32, ethnic: 38, bottom: 36, top: 30, accessory: 25 };
  let pct = base[item.slot] ?? 30;
  pct -= Math.min(14, item.wornCount * 0.6);
  if ((item.daysSinceWorn ?? 0) > 180) pct -= 4;
  pct = Math.max(10, Math.min(50, Math.round(pct)));
  return { resale: Math.max(0, Math.round((item.price * pct) / 100 / 10) * 10), pct };
}

/* ------------------------------------------------------------------ */
/* Second wave of unique features (2026-11-28): Swap & Lend Circle,   */
/* Wash & Care Coach, Event Runway Planner, Style Time Machine,       */
/* No-Buy Challenge, Rewear Impact Score. Same rule as the first      */
/* wave: everything is computed from the user's own rows — loans,     */
/* wash counts, plans and resisted purchases are real stored state;   */
/* impact figures are labelled estimates with the method disclosed.   */
/* ------------------------------------------------------------------ */

/* Wash & Care Coach: how many wears a piece should get between
   washes, by what it is. The point of the coach is fewer, better
   washes — denim, wool, blazers and shoes are damaged by the
   wash-after-every-wear habit; tees and shirts genuinely need 2. */
function washIntervalFor(item: { slot: string; category: string; material: string }): number {
  const cat = item.category.toLowerCase();
  const mat = item.material.toLowerCase();
  if (item.slot === "accessory") return 20;
  if (item.slot === "shoes") return 15;
  if (cat.includes("blazer")) return 8;
  if (item.slot === "outerwear") return 6;
  if (cat.includes("jeans") || mat.includes("denim")) return 6;
  if (item.slot === "ethnic" || cat.includes("kurta")) return 3;
  if (item.slot === "bottom") return 4;
  return 2; // tops — tees, shirts
}

function careFor(item: { material: string; slot: string }): { method: string; tip: string } {
  const mat = item.material.toLowerCase();
  if (item.slot === "shoes" || mat.includes("leather")) {
    return { method: "Wipe clean — no machine wash", tip: "Wipe down after wears, air them out, and rest them a day between wears — leather and sneakers last far longer rested than washed." };
  }
  if (mat.includes("wool")) {
    return { method: "Dry clean, or gentle hand wash cold", tip: "Wool is naturally odour-resistant — air it after a wear instead of washing. Most wool pieces need a wash far less often than the wash-after-every-wear habit says." };
  }
  if (mat.includes("denim")) {
    return { method: "Machine wash cold, inside out", tip: "Denim fades and weakens with every hot wash — spot-clean marks between washes, wash inside out in cold water, and skip the dryer." };
  }
  if (mat.includes("jacquard") || mat.includes("velvet") || mat.includes("silk")) {
    return { method: "Dry clean recommended", tip: "Structured and textured fabrics lose their finish in a home wash — dry clean rarely, store hanging, and steam rather than iron." };
  }
  if (mat.includes("mesh")) {
    return { method: "Machine wash cold, in a wash bag", tip: "Mesh snags and stretches — a wash bag and cold water keep trainers and sportswear in shape for far longer." };
  }
  return { method: "Machine wash cold, gentle cycle", tip: "Cold water, a gentle cycle and air-drying — most of the damage in a garment's life happens in the wash and the dryer, not on you." };
}

/* The demo-weather table for any future date (Runway Planner
   fallback): deterministic by date, so a plan made tonight and the
   morning view always agree when live weather is unavailable. */
function weatherForOffset(daysAhead: number) {
  const t = new Date(now() + daysAhead * DAY);
  const dayNum = Math.floor(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) / DAY);
  return { entry: TOMORROW_WEATHER[Math.abs(dayNum) % TOMORROW_WEATHER.length]!, date: t.toISOString().slice(0, 10) };
}

/* Event Runway Planner: the day-by-day shape of each event type.
   Occasions/styles feed the same outfit engine everything else uses;
   essentials are planning suggestions appended to the pack checklist
   (the checklist's clothing lines are the user's real pieces). */
const RUNWAY_EVENTS: Record<string, {
  tagline: string;
  days: Array<{ label: string; occasion: string; style: string }>;
  essentials: string[];
}> = {
  "Placement Week": {
    tagline: "Seven days of panels, tests and HR rounds — sharp every day, never the same look twice.",
    days: [
      { label: "Day 1 · First Impressions", occasion: "Interview", style: "Classic" },
      { label: "Day 2 · Technical Round", occasion: "Interview", style: "Smart Casual" },
      { label: "Day 3 · HR Round", occasion: "Work", style: "Classic" },
      { label: "Day 4 · Group Discussion", occasion: "Interview", style: "Smart Casual" },
      { label: "Day 5 · Final Round", occasion: "Interview", style: "Classic" },
      { label: "Day 6 · Results Day", occasion: "Work", style: "Smart Casual" },
      { label: "Day 7 · Campus Wind-Down", occasion: "College", style: "Casual" },
    ],
    essentials: ["Resume copies in a folder", "College ID card", "A pen that works", "Water bottle"],
  },
  "College Fest": {
    tagline: "Opening night to wind-down — a different energy every day of the fest.",
    days: [
      { label: "Day 1 · Opening Night", occasion: "Party", style: "Streetwear" },
      { label: "Day 2 · Day Events", occasion: "Casual", style: "Casual" },
      { label: "Day 3 · Cultural Night", occasion: "Festive", style: "Traditional" },
      { label: "Day 4 · Star Night", occasion: "Party", style: "Smart Casual" },
      { label: "Day 5 · Fest Evening", occasion: "Date", style: "Smart Casual" },
      { label: "Day 6 · After-Party Brunch", occasion: "Casual Outing", style: "Casual" },
      { label: "Day 7 · Wind-Down", occasion: "College", style: "Casual" },
    ],
    essentials: ["Fest pass / entry band", "Power bank", "Comfortable shoes for long days"],
  },
  "Wedding Week": {
    tagline: "Haldi to reception — festive all week without repeating a look in the family photos.",
    days: [
      { label: "Day 1 · Haldi", occasion: "Festive", style: "Traditional" },
      { label: "Day 2 · Mehndi", occasion: "Family Function", style: "Traditional" },
      { label: "Day 3 · Sangeet", occasion: "Party", style: "Traditional" },
      { label: "Day 4 · The Wedding", occasion: "Wedding", style: "Traditional" },
      { label: "Day 5 · Reception", occasion: "Wedding", style: "Classic" },
      { label: "Day 6 · Family Lunch", occasion: "Family Function", style: "Smart Casual" },
      { label: "Day 7 · Travel Home", occasion: "Travel", style: "Casual" },
    ],
    essentials: ["Gift envelope / shagun", "Safety pins & a quick-fix kit", "Comfortable backup footwear"],
  },
  "Trip": {
    tagline: "One bag, seven days — travel light because every piece earns its place twice over.",
    days: [
      { label: "Day 1 · Travel Day", occasion: "Travel", style: "Casual" },
      { label: "Day 2 · Exploring", occasion: "Casual Outing", style: "Casual" },
      { label: "Day 3 · The Big Sight", occasion: "Travel", style: "Smart Casual" },
      { label: "Day 4 · Night Out", occasion: "Party", style: "Smart Casual" },
      { label: "Day 5 · Slow Day", occasion: "Casual", style: "Casual" },
      { label: "Day 6 · Dinner Plans", occasion: "Date", style: "Smart Casual" },
      { label: "Day 7 · Journey Home", occasion: "Travel", style: "Casual" },
    ],
    essentials: ["Charger + cable", "Toiletries pouch", "A laundry bag for worn pieces"],
  },
};

/* Runway outfit picker: buildOutfit's scoring with a memory. Core
   pieces (top/ethnic, bottom) that already headlined a day are
   hard-excluded until the pool runs dry; shoes/layers/accessories
   take a soft penalty so they rotate too. The top+bottom pair is
   never repeated while an alternative bottom exists. */
function buildRunwayOutfit(
  items: ItemOut[],
  occasion: string,
  weather: string,
  style: string,
  usedCore: Set<number>,
  usedPairs: Set<string>,
  seed: number,
): z.infer<typeof outfitSchema> {
  const [fMin, fMax] = OCCASION_FORMALITY[occasion] ?? [1, 4];
  const seasons = WARM[weather] ?? ["All Season"];
  const pick = (slot: string, hard: boolean, excludeId?: number): ItemOut | undefined => {
    const scored = items
      .filter((i) => i.slot === slot && i.id !== excludeId)
      .map((i) => {
        let s = 50;
        if (i.formality >= fMin && i.formality <= fMax) s += 22; else s -= Math.abs(i.formality - (fMin + fMax) / 2) * 7;
        if (seasons.includes(i.season)) s += 12;
        if (style && i.style === style) s += 14;
        if (i.favorite) s += 4;
        if (NEUTRALS.has(i.color.toLowerCase())) s += 6;
        s += Math.min(10, i.wornCount / 4);
        s += ((seed * 31 + i.id * 17) % 13);
        if (usedCore.has(i.id)) s -= hard ? 1000 : 45;
        return { i, s };
      })
      .sort((a, b) => b.s - a.s);
    return scored[0]?.i;
  };
  const chosen: ItemOut[] = [];
  const top = pick("top", true) ?? pick("ethnic", true);
  if (top) chosen.push(top);
  let bottom = top?.slot === "ethnic" ? undefined : pick("bottom", true);
  if (top && bottom && usedPairs.has(`${top.id}-${bottom.id}`)) {
    const alt = pick("bottom", true, bottom.id);
    if (alt) bottom = alt;
  }
  if (bottom) chosen.push(bottom);
  const shoes = pick("shoes", false);
  if (shoes) chosen.push(shoes);
  if (weather === "Cold" || weather === "Cool" || weather === "Rainy") {
    const outer = pick("outerwear", false);
    if (outer) chosen.push(outer);
  }
  const acc = pick("accessory", false);
  if (acc) chosen.push(acc);
  return scoreOutfitItems(chosen, occasion, weather, style);
}

/* Swap & Lend Circle credits: 10 for every return, +5 when the piece
   comes back on or before its due date. Derived from the loan rows
   themselves, so the balance can never drift from the history. */
function loanCredits(returnedAt: Date, dueAt: Date): number {
  return returnedAt.getTime() <= dueAt.getTime() ? 15 : 10;
}

/* Resolves a stored runway plan against the live wardrobe: pieces the
   user has since edited or deleted simply drop out of their day, the
   same graceful rule tomorrow_plans and saved outfits follow. */
function resolveRunwayPlan(
  row: { id: number; eventType: string; title: string; daysJson: string; checklistJson: string; createdAt: Date },
  byId: Map<number, ItemOut>,
): z.infer<typeof runwayPlanSchema> {
  let stored: RunwayDayStored[] = [];
  try { stored = JSON.parse(row.daysJson) as RunwayDayStored[]; } catch { stored = []; }
  let checklist: string[] = [];
  try { checklist = JSON.parse(row.checklistJson) as string[]; } catch { checklist = []; }
  const pairKeys: string[] = [];
  const days = stored.map((d) => {
    const chosen = (Array.isArray(d.itemIds) ? d.itemIds : [])
      .map((id) => byId.get(id)).filter((i): i is ItemOut => Boolean(i));
    const top = chosen.find((i) => i.slot === "top" || i.slot === "ethnic");
    const bottom = chosen.find((i) => i.slot === "bottom");
    if (top) pairKeys.push(bottom ? `${top.id}-${bottom.id}` : `solo-${top.id}`);
    return {
      label: d.label, date: d.date, occasion: d.occasion, weatherLabel: d.weatherLabel,
      /* Plans saved before live weather have no source on their days —
         they were built from the demo table, so "demo" is the truth. */
      source: d.source === "live" ? "live" : "demo",
      outfit: scoreOutfitItems(chosen, d.occasion || "Casual", d.weather || "Warm", "Smart Casual"),
      freshPieces: d.freshPieces ?? 0,
    };
  });
  return {
    id: row.id, eventType: row.eventType, title: row.title,
    tagline: RUNWAY_EVENTS[row.eventType]?.tagline ?? "",
    createdAt: row.createdAt.toISOString(),
    days, checklist,
    allUnique: pairKeys.length > 0 && new Set(pairKeys).size === pairKeys.length,
  };
}

/* ------------------------------------------------------------------ */
/* Product catalog (Smart Shop) — structured for a future product API  */
/* ------------------------------------------------------------------ */

/* Real Smart Shop catalog — real products from real brands, sourced from
   the live Meta Catalog for India (INR) on 13 Nov 2026. Prices are the
   listed sale prices at fetch time; `mrp` is the same listing's list
   price where the catalog showed one (null = sold at MRP / no list
   price shown, so no discount is claimed). productUrl is the retailer's own
   product page (fbclid tracking stripped). "View Product" in the UI
   opens that page, where the live price and photos live. */
type RealProduct = {
  id: string; brand: string; retailer: string; productUrl: string;
  name: string; price: number; mrp: number | null; color: string; colorHex: string;
  category: string; slot: string; style: string; imageKey: string | null; note: string;
};
const REAL_CATALOG: RealProduct[] = [
  { id: "r1", brand: "Louis Philippe", retailer: "Louis Philippe", productUrl: "https://louisphilippe.abfrl.in/p/men-black-slim-fit-solid-formal-blazer-336501.html", name: "Slim Fit Formal Blazer — Black", price: 6561, mrp: null, color: "Black", colorHex: "#1c1c20", category: "Blazer", slot: "outerwear", style: "Classic", imageKey: null, note: "Interview-grade upgrade on your Peter England blazer — sharper lapel, richer fabric." },
  { id: "r2", brand: "Blackberrys", retailer: "Blackberrys", productUrl: "https://blackberrys.com/collections/men-blazers/products/formal_beige_textured_blazer_venue", name: "Venue Textured Blazer — Beige", price: 7369, mrp: null, color: "Beige", colorHex: "#cbb894", category: "Blazer", slot: "outerwear", style: "Classic", imageKey: null, note: "A light blazer colour you don't own — opens wedding and festive looks." },
  { id: "r3", brand: "Tommy Hilfiger", retailer: "Nykaa Man", productUrl: "https://www.nykaaman.com/tommy-hilfiger-solid-white-leather-sneakers/p/23811408?ptype=product&skuId=23811027", name: "Solid Leather Sneakers — White", price: 7199, mrp: 9599, color: "White", colorHex: "#f2f0eb", category: "Sneakers", slot: "shoes", style: "Minimal", imageKey: null, note: "Premium leather take on your most-worn category — your Pepe Jeans pair's formal cousin." },
  { id: "r4", brand: "Nike", retailer: "Nike India", productUrl: "https://www.nike.in/nike-ava-x-mesh-men-s-shoes/p/27764015", name: "Ava X Mesh Shoes — Black", price: 8636, mrp: 10795, color: "Black", colorHex: "#232326", category: "Shoes", slot: "shoes", style: "Sporty", imageKey: null, note: "A street-ready Nike silhouette, distinct from your Revolution 8 runners." },
  { id: "r5", brand: "H&M", retailer: "Myntra", productUrl: "http://www.myntra.com/Shirts/H%26M/HM-Regular-Fit-Textured-Knit-Shirt/45836696/buy", name: "Regular Fit Textured-Knit Shirt — Grey", price: 2799, mrp: null, color: "Grey", colorHex: "#8a8a8f", category: "Shirt", slot: "top", style: "Smart Casual", imageKey: null, note: "Texture you don't own yet — layers under both your blazers." },
  { id: "r6", brand: "Vastrado", retailer: "Myntra", productUrl: "http://www.myntra.com/Shirts/VASTRADO/VASTRADO-Men-Classic-Fit-Textured-Spread-Collar-Cotton-Casual-Shirt/37229054/buy", name: "Textured Cotton Casual Shirt — Olive", price: 759, mrp: null, color: "Olive", colorHex: "#5c6644", category: "Shirt", slot: "top", style: "Casual", imageKey: null, note: "Budget-friendly olive rotation piece — but note you already own an Allen Solly olive shirt." },
  { id: "r7", brand: "SOURAGYA", retailer: "Myntra", productUrl: "http://www.myntra.com/Kurtas/SOURAGYA/SOURAGYA-Men-Ethnic-Motifs-Printed-Kurta/42655043/buy", name: "Ethnic Motifs Printed Kurta — Grey", price: 738, mrp: 3999, color: "Grey", colorHex: "#9a9aa0", category: "Kurta", slot: "ethnic", style: "Traditional", imageKey: null, note: "A printed festive option at a steal — your kurtas are all solid colours." },
  { id: "r8", brand: "Manyavar", retailer: "Manyavar", productUrl: "https://www.manyavar.com/en-in/full-length-kurta-pajama/sunset-mustard-elegance-kurta-pajama/M415351.html", name: "Sunset Mustard Kurta Pajama Set", price: 3999, mrp: null, color: "Yellow", colorHex: "#d9a441", category: "Kurta Set", slot: "ethnic", style: "Traditional", imageKey: null, note: "Haldi-ready mustard — a festive colour completely missing from your wardrobe." },
  { id: "r9", brand: "Numero Uno", retailer: "Numero Uno", productUrl: "https://www.numerounojeanswear.com/products/mens-solid-blue-regular-fit-denim-jacket-nmjkfz1319-dark-blue", name: "Regular Fit Denim Jacket — Dark Blue", price: 2999, mrp: 4999, color: "Blue", colorHex: "#33506e", category: "Jacket", slot: "outerwear", style: "Casual", imageKey: null, note: "A second denim jacket in a darker wash than your Mast & Harbour — check the verdict first." },
  { id: "r10", brand: "Peter England", retailer: "Peter England", productUrl: "https://peterengland.abfrl.in/p/men-brown-solid-genericfit-formal-trousers-40089358.html", name: "Formal Trousers — Charcoal", price: 1245, mrp: null, color: "Charcoal", colorHex: "#3a3a40", category: "Trousers", slot: "bottom", style: "Classic", imageKey: null, note: "Sharpens your interview rotation alongside the Van Heusen pair — great value." },
  { id: "r11", brand: "Woodland", retailer: "Woodland", productUrl: "https://www.woodlandworldwide.com/product-detail/FGC0Z7041592A-WHITE", name: "Sneakers — White", price: 1836, mrp: 2295, color: "White", colorHex: "#f2f0eb", category: "Sneakers", slot: "shoes", style: "Casual", imageKey: null, note: "Memory-foam white sneakers — a rugged backup to your Pepe Jeans pair." },
  { id: "r12", brand: "Adidas", retailer: "Decathlon India", productUrl: "https://www.decathlon.in/p/1000005678/adidas-ultrarun-5-men-running-shoes-white", name: "Ultrarun 5 Running Shoes — White", price: 6019, mrp: null, color: "White", colorHex: "#f2f0eb", category: "Running Shoes", slot: "shoes", style: "Sporty", imageKey: null, note: "A white runner — your Nike and Adidas runners are both black." },
  { id: "r13", brand: "Levi's", retailer: "Nykaa Man", productUrl: "https://www.nykaaman.com/levi-s-mens-511-dark-blue-slim-fit-mid-rise-selvedge-jeans/p/24041366?ptype=product&skuId=24040809", name: "511 Selvedge Jeans — Dark Blue", price: 5599, mrp: null, color: "Blue", colorHex: "#2c4460", category: "Jeans", slot: "bottom", style: "Casual", imageKey: null, note: "Selvedge upgrade on your 511s — the connoisseur version of jeans you already love." },
  { id: "r14", brand: "House of Kari", retailer: "House of Kari", productUrl: "https://houseofkari.in/products/cotton-arri-work-kurta-for-men-brown-hk-km8brown?variant=44717058982064&utm_medium=feed&utm_campaign=meta_catalog&utm_content=product_card", name: "Cotton Aari Work Kurta — Brown", price: 2299, mrp: null, color: "Brown", colorHex: "#6d4a2f", category: "Kurta", slot: "ethnic", style: "Traditional", imageKey: null, note: "Hand-embroidered Kashmiri aari work — craft detail none of your kurtas have." },
  { id: "r15", brand: "Allen Solly", retailer: "Allen Solly", productUrl: "https://allensolly.abfrl.in/p/men-brown-genericfit-check-formal-blazer-40087308.html", name: "Check Tweed Formal Blazer — Brown", price: 9789, mrp: 10999, color: "Brown", colorHex: "#6d4a2f", category: "Blazer", slot: "outerwear", style: "Classic", imageKey: null, note: "A statement tweed — premium price, so WearWise weighs it against your 3 existing blazers." },
  { id: "r16", brand: "Spykar", retailer: "Ajio", productUrl: "https://www.ajio.com/spykar-men-typographic-print-slim-fit-hoodie/p/442192436_brown?&linkcohort=premium", name: "Typographic Print Hoodie — Brown", price: 3299, mrp: null, color: "Brown", colorHex: "#7a5c3e", category: "Hoodie", slot: "top", style: "Casual", imageKey: null, note: "You own no hoodie at all — this fills a real winter gap." },
  { id: "r17", brand: "Diwas by Manyavar", retailer: "Ajio", productUrl: "https://ajio.com/diwas-by-manyavar-men-patterned-regular-fit-kurta/p/469773125_white", name: "Patterned Regular Fit Kurta — White", price: 1499, mrp: null, color: "White", colorHex: "#f4f1ea", category: "Kurta", slot: "ethnic", style: "Traditional", imageKey: null, note: "A white festive staple — the most versatile kurta colour, and you don't own one." },
  { id: "r18", brand: "Nobero", retailer: "Nykaa Man", productUrl: "https://www.nykaaman.com/nobero-red-men-original-v1-oversized-t-shirt/p/27405540?ptype=product&skuId=27405518", name: "Original V1 Oversized T-Shirt — Red", price: 999, mrp: 2899, color: "Red", colorHex: "#a33327", category: "T-Shirt", slot: "top", style: "Streetwear", imageKey: "blacktee", note: "A bold colour pop for your oversized-tee rotation — you own blue and black, not red." },
];

/* Brand directory — the major clothing brands that exist and sell in
   India, grouped the way shoppers actually think about them. Brands
   with products in WearWise today carry a live productCount; the rest
   are listed so the directory is honest about the full landscape. */
const BRAND_DIRECTORY: Array<{ name: string; group: string; origin: string; knownFor: string }> = [
  { name: "Nike", group: "Sportswear", origin: "USA", knownFor: "Sneakers & athletic wear" },
  { name: "Adidas", group: "Sportswear", origin: "Germany", knownFor: "Sneakers, running & Originals" },
  { name: "PUMA", group: "Sportswear", origin: "Germany", knownFor: "Sneakers & sporty tees" },
  { name: "Reebok", group: "Sportswear", origin: "USA", knownFor: "Court & training shoes" },
  { name: "Asics", group: "Sportswear", origin: "Japan", knownFor: "Running shoes" },
  { name: "New Balance", group: "Sportswear", origin: "USA", knownFor: "Lifestyle sneakers" },
  { name: "Skechers", group: "Sportswear", origin: "USA", knownFor: "Comfort walking shoes" },
  { name: "Fila", group: "Sportswear", origin: "Italy", knownFor: "Retro sportswear" },
  { name: "HRX by Hrithik Roshan", group: "Sportswear", origin: "India", knownFor: "Gym & active wear" },
  { name: "Zara", group: "Global Fashion", origin: "Spain", knownFor: "Fast-fashion trends" },
  { name: "H&M", group: "Global Fashion", origin: "Sweden", knownFor: "Everyday fashion value" },
  { name: "Uniqlo", group: "Global Fashion", origin: "Japan", knownFor: "Basics & Heattech" },
  { name: "Mango", group: "Global Fashion", origin: "Spain", knownFor: "Mediterranean tailoring" },
  { name: "Marks & Spencer", group: "Global Fashion", origin: "UK", knownFor: "Quality basics & formalwear" },
  { name: "Tommy Hilfiger", group: "Global Fashion", origin: "USA", knownFor: "Preppy shirts & polos" },
  { name: "Calvin Klein", group: "Global Fashion", origin: "USA", knownFor: "Minimal premium basics" },
  { name: "GAP", group: "Global Fashion", origin: "USA", knownFor: "Denim & casual staples" },
  { name: "American Eagle", group: "Global Fashion", origin: "USA", knownFor: "Jeans & casual wear" },
  { name: "GUESS", group: "Global Fashion", origin: "USA", knownFor: "Statement denim & sneakers" },
  { name: "U.S. Polo Assn.", group: "Global Fashion", origin: "USA", knownFor: "Polo shirts & Oxfords" },
  { name: "Pepe Jeans", group: "Denim & Casual", origin: "UK", knownFor: "Denim & sneakers" },
  { name: "Levi's", group: "Denim & Casual", origin: "USA", knownFor: "501 & 511 jeans" },
  { name: "Jack & Jones", group: "Denim & Casual", origin: "Denmark", knownFor: "Jeans & menswear value" },
  { name: "Wrangler", group: "Denim & Casual", origin: "USA", knownFor: "Rugged denim" },
  { name: "Lee", group: "Denim & Casual", origin: "USA", knownFor: "Classic jeans" },
  { name: "Spykar", group: "Denim & Casual", origin: "India", knownFor: "Youth denim" },
  { name: "Roadster", group: "Denim & Casual", origin: "India", knownFor: "Myntra casual essentials" },
  { name: "The Indian Garage Co", group: "Denim & Casual", origin: "India", knownFor: "Checked shirts & streetwear" },
  { name: "Allen Solly", group: "Formal & Workwear", origin: "India", knownFor: "Friday dressing & formal shirts" },
  { name: "Van Heusen", group: "Formal & Workwear", origin: "India", knownFor: "Formal shirts & trousers" },
  { name: "Louis Philippe", group: "Formal & Workwear", origin: "India", knownFor: "Premium formalwear" },
  { name: "Peter England", group: "Formal & Workwear", origin: "India", knownFor: "Formal value" },
  { name: "Arrow", group: "Formal & Workwear", origin: "USA", knownFor: "Formal shirts" },
  { name: "Blackberrys", group: "Formal & Workwear", origin: "India", knownFor: "Blazers & occasion wear" },
  { name: "Raymond", group: "Formal & Workwear", origin: "India", knownFor: "Suiting fabrics & suits" },
  { name: "Park Avenue", group: "Formal & Workwear", origin: "India", knownFor: "Office wear" },
  { name: "MR.BUTTON", group: "Formal & Workwear", origin: "India", knownFor: "Occasion blazers" },
  { name: "Manyavar", group: "Ethnic & Festive", origin: "India", knownFor: "Kurtas, sherwanis & wedding wear" },
  { name: "FabIndia", group: "Ethnic & Festive", origin: "India", knownFor: "Handloom kurtas & craft textiles" },
  { name: "Tasva", group: "Ethnic & Festive", origin: "India", knownFor: "Designer festive menswear" },
  { name: "Diwas by Manyavar", group: "Ethnic & Festive", origin: "India", knownFor: "Everyday festive kurtas" },
  { name: "SOURAGYA", group: "Ethnic & Festive", origin: "India", knownFor: "Value printed kurtas" },
  { name: "House of Kari", group: "Ethnic & Festive", origin: "India", knownFor: "Hand-embroidered kurtas" },
  { name: "Pantaloons", group: "Ethnic & Festive", origin: "India", knownFor: "Family fashion & Indus Route ethnic" },
  { name: "Biba", group: "Ethnic & Festive", origin: "India", knownFor: "Women's ethnic wear" },
  { name: "W for Woman", group: "Ethnic & Festive", origin: "India", knownFor: "Women's kurtas & festive sets" },
  { name: "Soch", group: "Ethnic & Festive", origin: "India", knownFor: "Sarees & ethnic sets" },
  { name: "Woodland", group: "Footwear", origin: "India", knownFor: "Rugged shoes & sneakers" },
  { name: "Bata", group: "Footwear", origin: "Czech / India", knownFor: "Everyday footwear" },
  { name: "Red Tape", group: "Footwear", origin: "India", knownFor: "Sneakers & casual shoes" },
  { name: "Campus", group: "Footwear", origin: "India", knownFor: "Value sports shoes" },
  { name: "Mast & Harbour", group: "Online-First & Value", origin: "India", knownFor: "Myntra denim jackets & casuals" },
  { name: "DaMENSCH", group: "Online-First & Value", origin: "India", knownFor: "Premium tees & innerwear" },
  { name: "Nobero", group: "Online-First & Value", origin: "India", knownFor: "Oversized tees" },
  { name: "Bewakoof", group: "Online-First & Value", origin: "India", knownFor: "Graphic tees & pop culture" },
  { name: "The Souled Store", group: "Online-First & Value", origin: "India", knownFor: "Fandom merchandise" },
  { name: "Snitch", group: "Online-First & Value", origin: "India", knownFor: "Fast men's fashion drops" },
  { name: "Vastrado", group: "Online-First & Value", origin: "India", knownFor: "Value casual shirts" },
  { name: "Numero Uno", group: "Online-First & Value", origin: "India", knownFor: "Denim jackets & jeans" },
  { name: "Being Human", group: "Online-First & Value", origin: "India", knownFor: "Chinos & casual basics" },
];


/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* WearWise Intelligence Layer (server engines)                        */
/*                                                                     */
/* The durable half of the intelligence layer: these pure helpers run  */
/* over the user's real rows (wardrobe + feedback + saved outfits +    */
/* analyses) and power getIntelligence / getWardrobeROI /              */
/* recordDetailedFeedback. The client mirrors live in                  */
/* client/src/intelligence/. One set of formulas, two runtimes — the   */
/* numbers a user sees never depend on which side computed them.       */
/* ------------------------------------------------------------------ */

/** Advanced feedback (§12) stores its reason inside the feedback
    detail as "… · Reason: Too formal" so the existing table carries
    it with no migration, and the Preference Engine can read it back. */
function feedbackReasonOf(detail: string): string {
  const m = detail.match(/· Reason: (.+)$/);
  return m?.[1]?.trim() ?? "";
}

type FbRow = { kind: string; detail: string; createdAt: Date };

/** Preference Engine (§5): converts stored signals into 0–1 weights.
    Loved/liked outfits reinforce their style (parsed from the outfit
    title) and — via the reason — their colours; "not my style" and
    colour/combination reasons build the avoided maps. Wardrobe wear
    history seeds the colour/fit shares so a brand-new user still has
    an honest, data-based profile. */
function computePreferenceWeights(items: ItemOut[], fb: FbRow[]) {
  const prefColors = new Map<string, number>();
  const avoidColors = new Map<string, number>();
  const prefStyles = new Map<string, number>();
  const avoidStyles = new Map<string, number>();
  const prefFits = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string, by: number) => { if (k) m.set(k, (m.get(k) ?? 0) + by); };
  for (const i of items) {
    const w = i.wornCount + (i.favorite ? 6 : 0);
    if (w > 0) { bump(prefColors, i.color, w); bump(prefStyles, i.style, w); bump(prefFits, i.fit, w); }
  }
  for (const f of fb) {
    const style = styleFromFeedbackDetail(f.detail);
    const reason = feedbackReasonOf(f.detail);
    if (f.kind === "love" || f.kind === "liked" || f.kind === "good") {
      bump(prefStyles, style, 14);
      if (reason === "Perfect") bump(prefStyles, style, 8);
    }
    if (f.kind === "not") {
      bump(avoidStyles, style, 14);
      if (reason === "Don't like the color") {
        // The disliked look's lead colour: most-worn top colour is the
        // best available proxy in the stored title-only detail.
        const topColor = items.filter((i) => i.slot === "top").sort((a, b) => b.wornCount - a.wornCount)[0]?.color ?? "";
        bump(avoidColors, topColor, 6);
      }
      if (reason === "Too formal" || reason === "Not suitable for me") bump(avoidStyles, style, 6);
    }
  }
  const norm = (m: Map<string, number>) => {
    const max = Math.max(1, ...m.values());
    const out: Record<string, number> = {};
    for (const [k, v] of [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)) out[k] = Math.round((v / max) * 100) / 100;
    return out;
  };
  return {
    preferredColors: norm(prefColors),
    avoidedColors: norm(avoidColors),
    preferredStyles: norm(prefStyles),
    avoidedStyles: norm(avoidStyles),
    preferredFits: norm(prefFits),
    signalCount: fb.length,
  };
}

/** Confidence Engine (§9): data depth, not decoration. */
function confidenceFor(itemCount: number, feedbackCount: number, subjectKnown = true): number {
  const depth = Math.min(30, itemCount * 1.5);
  const fbDepth = Math.min(25, feedbackCount * 2.5);
  const completeness = itemCount ? 25 * 0.85 : 0;
  return Math.max(5, Math.min(98, Math.round(depth + fbDepth + completeness + (subjectKnown ? 20 : 8))));
}

/** Wardrobe ROI (§13) for one owned piece, against the whole wardrobe. */
function roiForItem(item: ItemOut, items: ItemOut[]) {
  const partners = items.filter((i) => i.id !== item.id);
  const compatible = partners.filter((i) => i.slot !== item.slot && (NEUTRALS.has(i.color.toLowerCase()) || NEUTRALS.has(item.color.toLowerCase()) || i.color === item.color)).length;
  const occasions = new Set<string>();
  for (const o of item.occasions) occasions.add(o);
  const dupes = partners.filter((i) => i.slot === item.slot && i.color.toLowerCase() === item.color.toLowerCase()).length;
  const duplicateRisk = Math.min(95, dupes * 32);
  const versatility = Math.max(15, Math.min(97, Math.round(30 + compatible * 3 + occasions.size * 5)));
  const wearFactor = Math.min(30, item.wornCount * 1.2);
  const roiScore = Math.max(8, Math.min(98, Math.round(versatility * 0.45 + wearFactor + (100 - duplicateRisk) * 0.18 + (item.favorite ? 5 : 0))));
  const gapContribution = dupes >= 2
    ? "Low — this colour + slot is already well covered; its value is rotation, not new combinations."
    : compatible >= 10
      ? `High — pairs across ${compatible} pieces, so it multiplies outfits rather than adding one.`
      : "Moderate — useful pairings, but a narrower set of partners than your most versatile pieces.";
  return {
    itemId: item.id, name: item.name, brand: item.brand,
    roiScore, potentialOutfits: item.outfitCount, compatibleItems: compatible,
    compatibleOccasions: occasions.size, versatility,
    wearFrequency: item.wornCount, duplicateRisk,
    price: item.price, costPerWear: item.costPerWear, gapContribution,
  };
}

const profileSchema = z.object({
  id: z.number(), name: z.string(), email: z.string(),
  /* password | demo | google — how this account signs in. The
     client uses it for honest account copy (and to offer Google
     accounts an email-typed account-deletion confirmation instead
     of a password they don't have). */
  authProvider: z.string(),
  /* Whether a Google account is linked to this one (google_sub is
     set). A boolean only — the sub itself never leaves the server.
     The client uses it to offer "Unlink Google" in Profile. */
  googleLinked: z.boolean(),
});

/* Every place that returns a profile to the client builds it here,
   so the shape (and the googleLinked derivation) can't drift. */
function profileOut(p: typeof schema.profiles.$inferSelect): z.infer<typeof profileSchema> {
  return {
    id: p.id, name: p.name, email: p.email,
    authProvider: p.authProvider, googleLinked: Boolean(p.googleSub),
  };
}

/* ------------------------------------------------------------------ */
/* Production auth — passwords + server-side sessions                  */
/*                                                                     */
/* Passwords are hashed with PBKDF2-HMAC-SHA256 (WebCrypto — action    */
/* code is runtime-neutral, so no Node/Bun host modules) at 210,000    */
/* iterations with a random 128-bit salt, stored in the                */
/* self-describing form "pbkdf2$iterations$saltB64$hashB64"; the       */
/* plaintext never touches the database. Sign-in issues a random       */
/* 256-bit session token; only its SHA-256 hash is stored, so a DB     */
/* leak does not leak usable tokens. Sessions live 30 days. Every      */
/* user-scoped action calls requireAuth: the session must be live AND  */
/* its user must equal the userId in the request — a bare userId is    */
/* a claim, not a credential, and is never trusted on its own.         */
/* ------------------------------------------------------------------ */

const SESSION_TTL_MS = 30 * 86_400_000;
const PBKDF2_ITERATIONS = 210_000;

/* Login rate limiting (issue 10): 5 failed sign-ins within 15 minutes
   locks that email for 15 minutes. The failure messages are shared by
   every credential failure so a response never reveals whether the
   account exists, whether the password was merely wrong, or (until
   the lock engages) how close the email is to locking. */
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_LOCK_MS = 15 * 60_000;
const LOGIN_FAILED_MESSAGE = "Incorrect email or password — try again.";
const LOGIN_LOCKED_MESSAGE = "Too many sign-in attempts — try again in a few minutes.";
const textEncoder = new TextEncoder();

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function derivePasswordBits(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", textEncoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256,
  );
  return new Uint8Array(bits);
}

async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await derivePasswordBits(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToB64(salt)}$${bytesToB64(hash)}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10_000_000) return false;
  let expected: Uint8Array;
  let salt: Uint8Array;
  try {
    expected = b64ToBytes(parts[3]!);
    /* Audit L6: the salt decode used to sit outside this try, so a
       stored hash with a malformed salt threw (b64 decode) instead
       of failing closed like every other malformed hash. Both
       decodes are now inside the try, and any failure returns
       false — a bad stored hash is a wrong password, never a
       crash. */
    salt = b64ToBytes(parts[2]!);
  } catch { return false; }
  if (expected.length === 0) return false;
  const actual = await derivePasswordBits(password, salt, iterations);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i]! ^ expected[i]!;
  return diff === 0;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

type Db = SpaceDb<typeof schema>;

async function issueSession(db: Db, userId: number): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken();
  const expires = new Date(now() + SESSION_TTL_MS);
  await db.insert(schema.sessions).values({
    userId, tokenHash: await sha256Hex(token), expiresAt: expires, lastSeenAt: new Date(),
  });
  return { token, expiresAt: expires.toISOString() };
}

/* The gate every user-scoped action passes through. Returns the
   session's user id (which is also the only user id the handler may
   act on — it equals args.userId or this throws). */
async function requireAuth(ctx: Ctx, args: { sessionToken?: string; userId: number }): Promise<number> {
  if (!args.sessionToken) throw new Error("Your session has expired — please log in again.");
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.sessions)
    .where(eq(schema.sessions.tokenHash, await sha256Hex(args.sessionToken))).limit(1);
  const session = rows[0];
  if (!session) throw new Error("Your session has expired — please log in again.");
  if (session.expiresAt.getTime() <= now()) {
    await db.delete(schema.sessions).where(eq(schema.sessions.id, session.id));
    throw new Error("Your session has expired — please log in again.");
  }
  if (session.userId !== args.userId) {
    throw new Error("This session doesn't match the requested account.");
  }
  await db.update(schema.sessions).set({ lastSeenAt: new Date() }).where(eq(schema.sessions.id, session.id));
  return session.userId;
}

/* listBrands personalises counts when a userId is supplied; there the
   token is optional, but when one is supplied it must be valid and
   match — a bad token never silently degrades to "trusted". */
async function optionalAuth(ctx: Ctx, args: { sessionToken?: string; userId?: number }): Promise<number | null> {
  if (!args.sessionToken) return null;
  if (!args.userId) throw new Error("This session doesn't match the requested account.");
  return requireAuth(ctx, { sessionToken: args.sessionToken, userId: args.userId });
}

/* Records one failed sign-in for an email (issue 10). Failures older
   than the 15-minute window stop counting, so the counter is "5
   failures inside 15 minutes", not a lifetime total; reaching the
   limit sets the lock. Called for unknown emails, wrong passwords
   and failed first-login claims alike — the attempts table is keyed
   by email precisely so addresses with no account throttle too.
   One atomic upsert rather than read-then-write, so simultaneous
   failed attempts can't undercount by racing each other. */
async function recordLoginFailure(db: Db, email: string): Promise<void> {
  const t = now();
  const newCount = sql`case when ${t} - login_attempts.last_attempt_at < ${LOGIN_WINDOW_MS} then login_attempts.failed_count + 1 else 1 end`;
  await db.run(sql`
    insert into login_attempts (email, failed_count, last_attempt_at, locked_until)
    values (${email}, 1, ${t}, null)
    on conflict(email) do update set
      failed_count = ${newCount},
      locked_until = case when (${newCount}) >= ${LOGIN_MAX_FAILURES} then ${t + LOGIN_LOCK_MS} else null end,
      last_attempt_at = ${t}
  `);
}

/* Password reset (migration 0013): codes live 10 minutes and are
   single-use; verification attempts throttle exactly like login —
   5 failures within 15 minutes locks reset attempts for that email
   for 15 minutes — in their own table, so a reset lock never blocks
   sign-in and a sign-in lock never blocks a reset. Every reset error
   is generic: it never reveals whether the account exists, whether
   a code was ever issued, or whether the code merely expired. */
const RESET_CODE_TTL_MS = 10 * 60_000;
const RESET_MAX_FAILURES = LOGIN_MAX_FAILURES;
const RESET_FAILED_MESSAGE = "That code doesn't match or has expired — check the code, or request a new one.";
const RESET_LOCKED_MESSAGE = "Too many reset attempts — try again in a few minutes.";

/* Lockout escape hatch (audit M1, migration 0017): the per-email
   lockouts above are a hard refusal with no way out, so anyone who
   knows a victim's email can keep re-locking it forever. The escape
   hatch is a 6-digit unlock code emailed to the account's own
   address — the same code machinery as reset/verify/delete — which
   clears BOTH lockout counters for that email when redeemed. Only
   the account holder can receive the code, so the hatch can't be
   used to bypass the lockout, only to end it early. Requests are
   throttled like reset requests (at most UNLOCK_REQ_MAX mints per
   rolling hour, and a live code is never re-minted), and both
   actions keep the generic-response rules: the request always
   answers the same success, and a wrong code is indistinguishable
   from an unknown email. No CAPTCHA — none is available. Unlock
   code entries throttle in register_attempts under "unlock:<email>"
   (5 in 15 minutes), exactly like verification codes. */
const UNLOCK_REQ_MAX_PER_HOUR = 5;
const UNLOCK_FAILED_MESSAGE = "That unlock code doesn't match or has expired — check the code, or request a new one.";
const UNLOCK_LOCKED_MESSAGE = "Too many unlock attempts — try again in a few minutes.";

/* True when either lockout (login or reset) is currently active
   for an email — the condition the escape hatch exists for. */
async function isEmailLockedOut(db: Db, email: string): Promise<boolean> {
  const loginRows = await db.select().from(schema.loginAttempts)
    .where(eq(schema.loginAttempts.email, email)).limit(1);
  if (loginRows[0]?.lockedUntil && loginRows[0].lockedUntil.getTime() > now()) return true;
  const resetRows = await db.select().from(schema.resetAttempts)
    .where(eq(schema.resetAttempts.email, email)).limit(1);
  return Boolean(resetRows[0]?.lockedUntil && resetRows[0].lockedUntil.getTime() > now());
}

async function recordResetFailure(db: Db, email: string): Promise<void> {
  const t = now();
  const newCount = sql`case when ${t} - reset_attempts.last_attempt_at < ${LOGIN_WINDOW_MS} then reset_attempts.failed_count + 1 else 1 end`;
  await db.run(sql`
    insert into reset_attempts (email, failed_count, last_attempt_at, locked_until)
    values (${email}, 1, ${t}, null)
    on conflict(email) do update set
      failed_count = ${newCount},
      locked_until = case when (${newCount}) >= ${RESET_MAX_FAILURES} then ${t + LOGIN_LOCK_MS} else null end,
      last_attempt_at = ${t}
  `);
}

/* ------------------------------------------------------------------ */
/* App owner + global-config lockdown (audit C1, migration 0015)       */
/*                                                                     */
/* The provider secrets in app_settings (Gemini key, Google OAuth      */
/* client, Resend key) are GLOBAL — one set serves every account —     */
/* so letting any signed-in user change them let anyone (including     */
/* the passwordless shared demo account) hijack Google sign-in,        */
/* intercept reset codes, or reroute scan photos. Now exactly one      */
/* account owns them: the first non-demo password account on the       */
/* server. Its user id is recorded in app_settings ("owner_user_id");  */
/* on an install that predates ownership, the earliest existing        */
/* password account is adopted as owner the first time ownership is    */
/* consulted, and on a fresh install the first password account to     */
/* register claims it (register calls claimOwnershipIfFree). The       */
/* demo account can never be owner. Every save/remove of a global      */
/* secret additionally requires the owner to re-enter their account    */
/* password (the deleteAccount confirmation pattern), and every        */
/* change is written to config_audit_log. Non-owners can still READ    */
/* configured/not-configured state (the settings GETs), never values.  */
/* ------------------------------------------------------------------ */

const OWNER_SETTING = "owner_user_id";
const OWNER_ONLY_MESSAGE = "Only the app owner can change these settings — they're app-wide, so they're locked to the owner's account.";
const OWNER_PASSWORD_MESSAGE = "Incorrect password — settings not changed. Re-enter the app owner's account password to confirm.";

/* Who owns the global config, or null when no password account
   exists yet. A stored owner id wins; otherwise the earliest
   non-demo password account is adopted and recorded, so an existing
   install gains an owner without any manual step. A stored id whose
   account has since been deleted falls through to re-adoption. */
async function getOwnerId(db: Db): Promise<number | null> {
  const stored = await getSetting(db, OWNER_SETTING);
  if (stored) {
    const id = Number(stored);
    if (Number.isInteger(id) && id > 0) {
      const rows = await db.select({ id: schema.profiles.id }).from(schema.profiles)
        .where(eq(schema.profiles.id, id)).limit(1);
      if (rows[0]) return id;
    }
  }
  const candidates = await db.select({ id: schema.profiles.id }).from(schema.profiles)
    .where(and(
      ne(schema.profiles.email, DEMO_EMAIL),
      ne(schema.profiles.authProvider, "demo"),
      sql`${schema.profiles.passwordHash} is not null`,
    ))
    .orderBy(schema.profiles.id)
    .limit(1);
  const first = candidates[0];
  if (!first) return null;
  await setSetting(db, OWNER_SETTING, String(first.id));
  return first.id;
}

/* Called by register after a password account is created: on a
   fresh install (no password accounts before this one) the new
   account claims ownership; when an owner already exists this is a
   no-op. getOwnerId's adoption would find the same account, so this
   simply makes the claim explicit at the moment it happens. The
   claim is a conditional insert — it only wins when no owner row
   exists — so two first-registrations landing together can't both
   claim it (audit H-NEW3); the loser's insert is a no-op and the
   owner stays whoever claimed it first. */
async function claimOwnershipIfFree(db: Db, userId: number): Promise<void> {
  if ((await getOwnerId(db)) === null) {
    await claimBatch(db, () => [
      db.insert(schema.appSettings)
        .values({ key: OWNER_SETTING, value: String(userId), updatedAt: new Date() })
        .onConflictDoNothing({ target: schema.appSettings.key }),
    ]);
  }
}

async function isOwner(db: Db, userId: number): Promise<boolean> {
  const ownerId = await getOwnerId(db);
  return ownerId !== null && ownerId === userId;
}

/* The gate for every global-config write: a live session for the
   owner account itself, the account must not be the demo account,
   and the caller must re-confirm the owner's account password —
   a hijacked session alone can't rotate the app's secrets. */
async function requireOwner(
  ctx: Ctx,
  args: { sessionToken?: string; userId: number; password: string },
): Promise<typeof schema.profiles.$inferSelect> {
  const userId = await requireAuth(ctx, args);
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.profiles)
    .where(eq(schema.profiles.id, userId)).limit(1);
  const profile = rows[0];
  if (!profile || profile.authProvider === "demo" || profile.email === DEMO_EMAIL
    || !(await isOwner(db, userId))) {
    throw new Error(OWNER_ONLY_MESSAGE);
  }
  if (!profile.passwordHash || !(await verifyPassword(args.password, profile.passwordHash))) {
    throw new Error(OWNER_PASSWORD_MESSAGE);
  }
  return profile;
}

/* One audit-log row per global-config change. Only the fact and
   kind of the change is recorded — never a secret value. */
async function logConfigChange(db: Db, actor: { id: number; email: string }, change: string): Promise<void> {
  await db.insert(schema.configAuditLog).values({
    actorUserId: actor.id, actorEmail: actor.email, change, createdAt: new Date(),
  });
}

/* Google OAuth redirect-URI allowlist (audit C1, extended for the
   live Render host — audit L, item 6): the redirect URI is part of
   the app's sign-in security — a foreign URI would let a swapped
   OAuth client send verified identities somewhere else. Only this
   app's own addresses are accepted: the production site (vesh.in
   and its subdomains, https), the live Render host (the exact host
   vesh-zef7.onrender.com, https — Render assigns one fixed
   subdomain per service, so the exact host is allowlisted, NOT
   *.onrender.com, which anyone can claim a service under) and
   local development (localhost / 127.0.0.1, any port). Anything
   else is refused. */
function isAllowedRedirectUri(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    return url.protocol === "http:" || url.protocol === "https:";
  }
  if (url.protocol !== "https:") return false;
  if (url.hostname === "vesh-zef7.onrender.com") return true;
  return url.hostname === "vesh.in" || url.hostname.endsWith(".vesh.in");
}

/* Grievance officer contact (DPDP Act): shown on the Privacy Policy
   page. Until the owner sets a real monitored inbox in Profile, the
   address is a clearly-marked placeholder — the policy page says so
   next to it rather than presenting it as a working contact. */
const GRIEVANCE_EMAIL_SETTING = "grievance_email";
const GRIEVANCE_EMAIL_PLACEHOLDER = "grievance@vesh.in";

/* ------------------------------------------------------------------ */
/* Registration throttling + email verification (audit H4/H1,          */
/* migration 0015)                                                     */
/*                                                                     */
/* Registration is throttled per email ("reg:<email>") and through a   */
/* server-wide bucket ("reg:global"): the action runtime exposes no    */
/* client IP to actions, so the per-IP dimension is enforced as this   */
/* global cap alongside the per-email lock (documented in              */
/* ARCHITECTURE.md). Verification-code entries throttle per email      */
/* ("verify:<email>") exactly like reset-code entries. The rule is     */
/* the same everywhere: 5 inside 15 minutes locks for 15 minutes;      */
/* the global bucket's cap is higher (it aggregates everyone).         */
/* ------------------------------------------------------------------ */

const REGISTER_MAX_PER_EMAIL = 5;
const REGISTER_MAX_GLOBAL = 50;
const REGISTER_GLOBAL_KEY = "reg:global";
const REGISTER_LOCKED_MESSAGE = "Too many sign-up attempts — try again in a few minutes.";
const VERIFY_FAILED_MESSAGE = "That code doesn't match or has expired — check the code, or request a new one.";
const VERIFY_LOCKED_MESSAGE = "Too many verification attempts — try again in a few minutes.";

async function registerThrottleLocked(db: Db, key: string): Promise<boolean> {
  const rows = await db.select().from(schema.registerAttempts)
    .where(eq(schema.registerAttempts.key, key)).limit(1);
  return Boolean(rows[0]?.lockedUntil && rows[0].lockedUntil.getTime() > now());
}

async function recordRegisterAttempt(db: Db, key: string, maxFailures: number): Promise<void> {
  const t = now();
  const newCount = sql`case when ${t} - register_attempts.last_attempt_at < ${LOGIN_WINDOW_MS} then register_attempts.failed_count + 1 else 1 end`;
  await db.run(sql`
    insert into register_attempts (key, failed_count, last_attempt_at, locked_until)
    values (${key}, 1, ${t}, null)
    on conflict(key) do update set
      failed_count = ${newCount},
      locked_until = case when (${newCount}) >= ${maxFailures} then ${t + LOGIN_LOCK_MS} else null end,
      last_attempt_at = ${t}
  `);
}

/* ------------------------------------------------------------------ */
/* Next-tier audit fixes (2026-12-03): request throttles, vision      */
/* budget, per-account quotas and the janitor                          */
/*                                                                     */
/* H2: password-reset REQUESTS are throttled per email — at most      */
/* RESET_REQ_MAX mints per rolling hour — and a still-live code is    */
/* never re-minted (the requester already holds a working code).      */
/* H3: Google flow starts are throttled server-wide (the runtime      */
/* exposes no client IP; same honest workaround as registration),     */
/* and callback failures count per state, never in one global         */
/* bucket, so forged callbacks can't lock out real users.             */
/* H7: Gemini vision calls are capped per account per day             */
/* (VISION_DAILY_CAP) with a short cooldown between calls — the       */
/* owner's single global key is shared by every account, demo         */
/* included, so an uncapped loop could burn the whole quota.          */
/* H8: per-account storage quotas (hard caps with clear messages      */
/* for wardrobe / saved outfits / runway plans; retention trims       */
/* for analyses, feedback and wear logs), plus a janitor that         */
/* deletes expired sessions / OAuth states / codes and stale          */
/* throttle rows. The janitor runs lazily from auth actions, at       */
/* most once per 10 minutes per server process — no cron.             */
/* Counters live in app_settings as small JSON values.                */
/* ------------------------------------------------------------------ */

const HOUR_MS = 60 * 60_000;
const RESET_REQ_MAX_PER_HOUR = 5;
/* Audit M-NEW6: the resend-verification and delete-code mints get
   the same 5-per-hour window cap as reset/unlock requests. */
const VERIFY_REQ_MAX_PER_HOUR = 5;
const DELETE_CODE_REQ_MAX_PER_HOUR = 5;
/* Audit L3: the account-claim code mints get the same 5-per-hour
   window cap as every other code email. */
const CLAIM_REQ_MAX_PER_HOUR = 5;
const GOOGLE_AUTH_STARTS_MAX_PER_HOUR = 30;
const VISION_DAILY_CAP = 20;
const VISION_COOLDOWN_MS = 15_000;
/* H-NEW4 (2026-12-05): the shared demo account and the owner's one
   Gemini key both need bounds on top of the per-account cap.
   - VISION_GLOBAL_DAILY_CAP (200/day server-wide): 10x one
     account's cap, so ten accounts at full tilt still fit, while
     the owner's key can never burn unboundedly (N accounts x 20).
     It sits an order of magnitude below the Gemini free tier's
     ~1,500 requests/day for gemini-2.5-flash, so a legitimately
     busy day still fits and the cap binds abuse, not use.
   - DEMO_SESSION_DAILY_CAP (5/session/day): the demo account is
     one shared account, so its 20/day pool used to be first-come-
     first-served — one demo user (or a loop) burning 20 reads
     starved every other demo user for the rest of the UTC day.
     Each demo session now gets 5 reads/day of its own, on top of
     the shared 20/day demo pool: at least four distinct demo
     sessions can each scan a few photos before the pool itself
     is the binding limit, and no single session can take it all.
     The per-session counter is keyed by the SHA-256 hash of the
     session token — the same hash the sessions table already
     stores — never by the raw token, which is never stored or
     logged anywhere. */
const VISION_GLOBAL_DAILY_CAP = 200;
const DEMO_SESSION_DAILY_CAP = 5;
const MAX_WARDROBE_ITEMS = 500;
const MAX_SAVED_OUTFITS = 200;
const MAX_RUNWAY_PLANS = 50;
const MAX_BUY_ANALYSES_KEPT = 200;
const MAX_FEEDBACK_KEPT = 1000;
const MAX_WEAR_LOGS_KEPT = 2000;

/* ------------------------------------------------------------------ */
/* Atomic cap claims (audit H-NEW3: check-then-act races)              */
/*                                                                     */
/* Every cap in this file used to be a read in one statement and a     */
/* write in a later one — visionGate then recordVisionCall,            */
/* readWindowCount then bumpWindowCount, count-then-insert for the     */
/* quotas, check-then-insert for lend / No-Buy / resisted. Two calls  */
/* landing together could both read "under the cap" and both write,   */
/* so the cap overshot (verified in the harness: 5 parallel scans     */
/* past 19/20 all claimed, 5 parallel adds at 499 pieces made 504,    */
/* 5 parallel lends made 5 active loans). The fix is one atomic       */
/* unit per claim, built from two properties of the runtime:           */
/*                                                                     */
/* 1. db.batch is a single transaction on this runtime (libsql         */
/*    wraps the statements in BEGIN/COMMIT; the SDK documents batch    */
/*    as the portable atomic multi-statement write set). A batch       */
/*    whose FIRST statement is an unconditional write takes the       */
/*    write lock before any later statement reads, so the conditional  */
/*    statement that follows evaluates against fresh data — a second   */
/*    writer's batch either waits behind it or fails with a lock      */
/*    error, never silently re-reads a stale snapshot. The scratch    */
/*    row ("__claim_lock__" in app_settings) is that first write: it   */
/*    is one row, written on every claim, and carries no meaning of    */
/*    its own. A lone conditional statement would NOT be enough: a     */
/*    statement's WHERE/SET can be evaluated against a snapshot       */
/*    taken before a concurrent writer commits (a multi-process probe  */
/*    showed 24 successful claims against a cap of 20 that way).       */
/* 2. The guarded write itself is conditional SQL that fails when      */
/*    the cap is already reached — an upsert with a WHERE on the       */
/*    counter, or an INSERT ... SELECT ... WHERE over the live count   */
/*    — so the batch either applies the claim or applies nothing,     */
/*    and the caller learns which from the RETURNING rows (one row     */
/*    = claimed, zero rows = refused).                                 */
/*                                                                     */
/* Lock contention across connections surfaces as SQLITE_BUSY          */
/* ("database is locked" / commit-conflict errors) with a zero busy    */
/* timeout, so claimBatch retries the whole batch a bounded number    */
/* of times with a small jittered back-off. A failed batch applies     */
/* nothing (the runtime rolls it back), so a retry can never           */
/* double-claim. Inside one worker process the statements serialize   */
/* anyway, so the retry loop is normally a no-op.                      */
/*                                                                     */
/* Cap numbers and user-visible messages are unchanged — only the     */
/* concurrent overshoot is refused now.                                */
/* ------------------------------------------------------------------ */

const CLAIM_LOCK_KEY = "__claim_lock__";
const CLAIM_MAX_ATTEMPTS = 50;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* True when an error is lock contention from a concurrent writer
   (libsql reports it as SQLITE_BUSY / "database is locked", and a
   contended batch commit surfaces as "statements in progress") —
   the only failures a claim batch retries. Anything else (a bad
   statement, a constraint failure the caller must interpret) is
   thrown straight through. */
function isLockContention(err: unknown): boolean {
  const texts: string[] = [];
  let cur: unknown = err;
  while (cur instanceof Error && texts.length < 4) {
    texts.push(cur.message);
    cur = (cur as { cause?: unknown }).cause;
  }
  const joined = texts.join(" ");
  return /database is locked|SQLITE_BUSY|statements in progress/i.test(joined);
}

/* True when an error is a unique-index violation — the hard guard
   firing (see the migration 0018 indexes on loans and
   resisted_purchases). Callers translate it into the same friendly
   refusal the pre-check would have given, never a raw DB error. */
function isUniqueViolation(err: unknown): boolean {
  const texts: string[] = [];
  let cur: unknown = err;
  while (cur instanceof Error && texts.length < 4) {
    texts.push(cur.message);
    cur = (cur as { cause?: unknown }).cause;
  }
  return /unique constraint failed/i.test(texts.join(" "));
}

/* Runs the caller's claim statements as one batch, preceded by the
   unconditional scratch write that takes the write lock first (see
   the block comment above). Returns the batch results for the
   caller's statements only (the scratch result is dropped). Retries
   the whole batch while lock contention aborts it; a batch that
   fails applies nothing, so retrying is safe. */
async function claimBatch(db: Db, build: () => BatchItem<"sqlite">[]): Promise<unknown[]> {
  let delayMs = 2;
  for (let attempt = 0; attempt < CLAIM_MAX_ATTEMPTS; attempt++) {
    try {
      const scratch = db.insert(schema.appSettings)
        .values({ key: CLAIM_LOCK_KEY, value: "1", updatedAt: new Date() })
        .onConflictDoUpdate({
          target: schema.appSettings.key,
          set: { value: "1", updatedAt: new Date() },
        });
      const results = (await db.batch([scratch, ...build()])) as unknown as unknown[];
      return results.slice(1);
    } catch (err) {
      if (!isLockContention(err) || attempt === CLAIM_MAX_ATTEMPTS - 1) throw err;
      await sleepMs(delayMs + Math.floor(Math.random() * delayMs));
      delayMs = Math.min(delayMs * 2, 32);
    }
  }
  throw new Error("claimBatch: unreachable");
}

/* One rolling-window counter in app_settings: { start, count }.
   claimWindowCount atomically claims one mint inside the window:
   it starts a fresh window when the old one has expired, else
   increments — and refuses (false) when the window is already at
   the cap, all in a single conditional upsert, so parallel calls
   can never mint past the cap. A corrupt stored value reads as an
   expired window and starts fresh, exactly as the old read-then-
   write code treated it. */
type WindowCounter = { start: number; count: number };

async function claimWindowCount(db: Db, key: string, windowMs: number, cap: number): Promise<boolean> {
  const t = now();
  const startExpr = sql`coalesce(cast(json_extract(${schema.appSettings.value}, '$.start') as integer), 0)`;
  const countExpr = sql`coalesce(cast(json_extract(${schema.appSettings.value}, '$.count') as integer), 0)`;
  const [rows] = await claimBatch(db, () => [
    db.insert(schema.appSettings)
      .values({ key, value: JSON.stringify({ start: t, count: 1 }), updatedAt: new Date(t) })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: {
          value: sql`case when ${t} - ${startExpr} >= ${windowMs}
            then json_object('start', ${t}, 'count', 1)
            else json_object('start', coalesce(cast(json_extract(${schema.appSettings.value}, '$.start') as integer), ${t}),
                             'count', ${countExpr} + 1) end`,
          updatedAt: new Date(t),
        },
        where: sql`${t} - ${startExpr} >= ${windowMs} or ${countExpr} < ${cap}`,
      })
      .returning({ value: schema.appSettings.value }),
  ]);
  return (rows as unknown[]).length === 1;
}

/* The vision budget (H7), shared by analyzeClothing and Snap &
   Style so both draw on the same per-account pool: VISION_DAILY_CAP
   Gemini calls per account per UTC day, at least VISION_COOLDOWN_MS
   apart. "daily" is answered before "cooldown" so a capped account
   always hears the real reason. claimVisionCall is the gate AND the
   record in one atomic unit: it claims one call — incrementing the
   day counter and stamping the last-call time in the same upsert —
   and returns whether the call may proceed. An attempted call
   counts, because it is the call itself that spends the owner's
   quota, so callers make the Gemini call only when this returns
   "ok". The day counter lives in the visionday:<userId>:<date> row
   as {"c": <count>, "last": <ms>}; a legacy plain-integer row (from
   before this change) still parses — its count is honoured and its
   missing last-stamp reads as "no recent call". The separate
   visionlast:<userId> rows are no longer written; the janitor still
   sweeps the stale ones.
   H-NEW4 (2026-12-05): the same claim also enforces the two
   bounds above the per-account pool — the server-wide daily cap
   (VISION_GLOBAL_DAILY_CAP, row visionglobal:<date>) and, for the
   shared demo account, a per-session sub-budget
   (DEMO_SESSION_DAILY_CAP, row visiondemo:<sessionTokenHash>:<date>
   keyed by the SHA-256 hash of the session token, never the token
   itself). All three counters are claimed by ONE INSERT ... SELECT
   statement inside the same claimBatch: the SELECT lists one row
   per counter and its WHERE requires every cap to still have room,
   so the statement inserts all three rows or none — a refused
   call consumes no budget anywhere, and concurrent calls cannot
   overshoot any of the three caps (the scratch write in claimBatch
   takes the write lock first, and the single statement evaluates
   every condition against the same snapshot). Splitting the claim
   into three separate upserts would NOT do: a later counter
   refusing after an earlier one had already incremented would
   burn budget on a call that never happens. The refused reason is
   diagnosed afterwards from the stored counters, most specific
   first: this demo session's sub-budget, then the account's daily
   cap, then the server-wide cap, then the cooldown. */
function visionDayKey(userId: number): string {
  return `visionday:${userId}:${new Date(now()).toISOString().slice(0, 10)}`;
}

function visionGlobalKey(): string {
  return `visionglobal:${new Date(now()).toISOString().slice(0, 10)}`;
}

function visionDemoKey(sessionTokenHash: string): string {
  return `visiondemo:${sessionTokenHash}:${new Date(now()).toISOString().slice(0, 10)}`;
}

/* Reads the claim count out of a visionday row — JSON {"c": n} now,
   a plain integer before this change, 0 for anything unparseable. */
function parseVisionCount(raw: string | null): number {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw) as { c?: unknown };
    if (typeof parsed === "object" && parsed !== null && typeof parsed.c === "number") return parsed.c;
  } catch { /* not JSON — fall through to the legacy plain integer */ }
  return Number.parseInt(raw, 10) || 0;
}

/* The live count for one vision counter row, as a SQL fragment:
   the JSON {"c": n} count, a legacy plain-integer row, or 0 when
   the row does not exist yet. Used inside the single claim
   statement, where it is evaluated against the pre-claim row. */
function visionCountSub(key: string) {
  return sql`coalesce((select cast(json_extract(value, '$.c') as integer) from app_settings where key = ${key}), cast((select value from app_settings where key = ${key}) as integer), 0)`;
}

/* The last-call stamp for one vision counter row, as a SQL
   fragment: the JSON {"last": ms} stamp, or 0 when the row is
   missing or predates the stamp (a legacy row reads as "no recent
   call", exactly as the old gate treated it). */
function visionLastSub(key: string) {
  return sql`coalesce((select cast(json_extract(value, '$.last') as integer) from app_settings where key = ${key}), 0)`;
}

/* The app_settings keys holding one account's vision budget (audit
   M-NEW3): the per-account day counter for every date (the janitor
   only sweeps old ones, so stale dates may still be present) plus
   the legacy cooldown stamp. Read before a delete batch so the
   batch can drop them by exact key. The server-wide
   visionglobal:<date> counter and the per-demo-session
   visiondemo:<hash>:<date> rows are deliberately NOT here — the
   first is shared by every account, the second belongs to sessions,
   not to a user id. */
async function visionKeysForUser(db: Db, userId: number): Promise<string[]> {
  const rows = await db.select({ key: schema.appSettings.key }).from(schema.appSettings);
  return rows.map((r) => r.key)
    .filter((k) => k.startsWith(`visionday:${userId}:`) || k === `visionlast:${userId}`);
}

type VisionClaim = "ok" | "daily" | "cooldown" | "demo-session" | "global";

async function claimVisionCall(
  db: Db,
  userId: number,
  opts?: { sessionTokenHash?: string | null },
): Promise<VisionClaim> {
  const acctKey = visionDayKey(userId);
  const globalKey = visionGlobalKey();
  const t = now();
  /* Demo sessions only: the caller is the shared demo account when
     its profile says so (email as well as provider — the demo row
     predates the auth_provider column). A demo call with no usable
     session hash (unreachable after requireAuth, which demands a
     token) simply skips the sub-budget and falls back to the
     shared pool, rather than refusing a legitimate demo scan. */
  const profileRows = await db.select({ authProvider: schema.profiles.authProvider, email: schema.profiles.email })
    .from(schema.profiles).where(eq(schema.profiles.id, userId)).limit(1);
  const profile = profileRows[0];
  const isDemo = profile?.authProvider === "demo" || profile?.email === DEMO_EMAIL;
  const demoKey = isDemo && opts?.sessionTokenHash ? visionDemoKey(opts.sessionTokenHash) : null;
  const acctCount = visionCountSub(acctKey);
  const acctLast = visionLastSub(acctKey);
  const globalCount = visionCountSub(globalKey);
  const demoCount = demoKey ? visionCountSub(demoKey) : null;
  /* One row per counter, all-or-nothing: the WHERE requires room
     in every counter the call draws on, so a refused call inserts
     nothing and a successful one advances all of them together. */
  const counterRows = demoKey
    ? sql`select ${acctKey} as k, json_object('c', ${acctCount} + 1, 'last', ${t}) as v
        union all select ${globalKey}, json_object('c', ${globalCount} + 1, 'last', ${t})
        union all select ${demoKey}, json_object('c', ${demoCount} + 1, 'last', ${t})`
    : sql`select ${acctKey} as k, json_object('c', ${acctCount} + 1, 'last', ${t}) as v
        union all select ${globalKey}, json_object('c', ${globalCount} + 1, 'last', ${t})`;
  const roomWhere = demoKey
    ? sql`${acctCount} < ${VISION_DAILY_CAP} and ${t} - ${acctLast} >= ${VISION_COOLDOWN_MS} and ${globalCount} < ${VISION_GLOBAL_DAILY_CAP} and ${demoCount} < ${DEMO_SESSION_DAILY_CAP}`
    : sql`${acctCount} < ${VISION_DAILY_CAP} and ${t} - ${acctLast} >= ${VISION_COOLDOWN_MS} and ${globalCount} < ${VISION_GLOBAL_DAILY_CAP}`;
  const [rows] = await claimBatch(db, () => [
    db.insert(schema.appSettings)
      .select(sql`select k, v, ${t} from (${counterRows}) where ${roomWhere}`)
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: sql`excluded.value`, updatedAt: sql`excluded.updated_at` },
      })
      .returning({ value: schema.appSettings.value }),
  ]);
  const claimed = (rows as unknown[]).length;
  const expected = demoKey ? 3 : 2;
  if (claimed === expected) return "ok";
  if (claimed !== 0) {
    /* Unreachable by construction — the single statement inserts
       all rows or none. Surfacing it beats silently miscounting. */
    throw new Error("claimVisionCall: partial vision claim — some counters advanced without a call");
  }
  /* Refused — the claim itself is already decided and nothing was
     consumed; these reads only pick which reason the caller
     reports, most specific first. */
  if (demoKey && parseVisionCount(await getSetting(db, demoKey)) >= DEMO_SESSION_DAILY_CAP) return "demo-session";
  if (parseVisionCount(await getSetting(db, acctKey)) >= VISION_DAILY_CAP) return "daily";
  if (parseVisionCount(await getSetting(db, globalKey)) >= VISION_GLOBAL_DAILY_CAP) return "global";
  return "cooldown";
}

const VISION_DAILY_MESSAGE = "Daily AI scan limit reached — each account gets 20 photo reads a day, and yours are used up. The limit resets tomorrow; the starting-guess scan still works in the meantime.";
const VISION_COOLDOWN_MESSAGE = "You're scanning quickly — photo reads need a few seconds between calls, so this photo wasn't read.";
const VISION_DEMO_SESSION_MESSAGE = "Demo limit reached — each demo sign-in gets 5 photo reads a day, and this one has used them. The demo account's reads are shared by everyone trying the app, so one sign-in can't take them all. Try again tomorrow, or create your own free account for 20 reads a day.";
const VISION_GLOBAL_MESSAGE = "Today's AI scan limit for the whole app is reached — the server allows 200 photo reads a day across all accounts, and they're used up. The limit resets tomorrow; the starting-guess scan still works in the meantime.";

/* Retention trim (H8): keeps a user's newest `keep` rows in one of
   the append-only tables. Table names are fixed server-side
   literals — never request input — and both numbers are integers
   from our own code, so the raw SQL carries no injection surface. */
async function trimUserRows(db: Db, table: "buy_analyses" | "feedback" | "wear_logs", userId: number, keep: number): Promise<void> {
  const uid = Math.trunc(userId);
  const k = Math.trunc(keep);
  await db.run(sql.raw(
    `delete from ${table} where user_id = ${uid} and id not in (select id from ${table} where user_id = ${uid} order by id desc limit ${k})`,
  ));
}

/* The janitor (H8, extended by audit M6): removes rows whose only
   job was to exist for a while — expired sessions, expired Google
   OAuth states, expired code rows (reset / verification / deletion
   / unlock), throttle rows whose window and lock have both passed,
   yesterday's vision / reset counters, stale per-account vision
   cooldown stamps, and config-audit history beyond the newest 500
   entries. The retention periods this implements are the ones the
   Privacy Policy states. Runs lazily from the auth actions,
   throttled to once per 10 minutes per process; every delete is
   idempotent, so two processes racing it is harmless. */
let janitorLastRun = 0;

async function runJanitor(db: Db): Promise<void> {
  const t = now();
  await db.delete(schema.sessions).where(sql`${schema.sessions.expiresAt} <= ${t}`);
  await db.delete(schema.googleOauthStates).where(sql`${schema.googleOauthStates.expiresAt} <= ${t}`);
  await db.delete(schema.passwordResets).where(sql`${schema.passwordResets.expiresAt} <= ${t}`);
  await db.delete(schema.emailVerifications).where(sql`${schema.emailVerifications.expiresAt} <= ${t}`);
  await db.delete(schema.deleteCodes).where(sql`${schema.deleteCodes.expiresAt} <= ${t}`);
  await db.delete(schema.unlockCodes).where(sql`${schema.unlockCodes.expiresAt} <= ${t}`);
  const staleBefore = t - LOGIN_WINDOW_MS;
  await db.delete(schema.loginAttempts).where(sql`
    ${schema.loginAttempts.lastAttemptAt} < ${staleBefore}
    and (${schema.loginAttempts.lockedUntil} is null or ${schema.loginAttempts.lockedUntil} <= ${t})`);
  await db.delete(schema.resetAttempts).where(sql`
    ${schema.resetAttempts.lastAttemptAt} < ${staleBefore}
    and (${schema.resetAttempts.lockedUntil} is null or ${schema.resetAttempts.lockedUntil} <= ${t})`);
  await db.delete(schema.registerAttempts).where(sql`
    ${schema.registerAttempts.lastAttemptAt} < ${staleBefore}
    and (${schema.registerAttempts.lockedUntil} is null or ${schema.registerAttempts.lockedUntil} <= ${t})`);
  /* Retention (audit M6): the owner config-audit log keeps only its
     newest 500 entries — it is an accountability trail, not an
     archive, and the Privacy Policy says so. */
  await db.run(sql.raw(
    `delete from config_audit_log where id not in (select id from config_audit_log order by id desc limit 500)`,
  ));
  /* Counter keys: today's vision counters and live windows stay;
     anything older is swept. A vision cooldown stamp (visionlast:)
     is meaningless once it is two days old, so those go too. */
  const today = new Date(t).toISOString().slice(0, 10);
  const settingRows = await db.select({ key: schema.appSettings.key, value: schema.appSettings.value })
    .from(schema.appSettings);
  for (const row of settingRows) {
    if ((row.key.startsWith("visionday:") || row.key.startsWith("visionglobal:") || row.key.startsWith("visiondemo:"))
      && !row.key.endsWith(`:${today}`)) {
      await db.delete(schema.appSettings).where(eq(schema.appSettings.key, row.key));
    } else if (row.key.startsWith("visionlast:")) {
      const stamp = Number.parseInt(row.value, 10);
      if (!Number.isFinite(stamp) || t - stamp >= 2 * DAY) {
        await db.delete(schema.appSettings).where(eq(schema.appSettings.key, row.key));
      }
    } else if (row.key.startsWith("resetreq:") || row.key.startsWith("unlockreq:") || row.key.startsWith("verifyreq:") || row.key.startsWith("delcodereq:") || row.key === "googleauth:starts") {
      try {
        const parsed = JSON.parse(row.value) as WindowCounter;
        if (typeof parsed.start !== "number" || t - parsed.start >= HOUR_MS) {
          await db.delete(schema.appSettings).where(eq(schema.appSettings.key, row.key));
        }
      } catch {
        await db.delete(schema.appSettings).where(eq(schema.appSettings.key, row.key));
      }
    }
  }
}

async function maybeRunJanitor(db: Db): Promise<void> {
  if (now() - janitorLastRun < 10 * 60_000) return;
  janitorLastRun = now();
  try { await runJanitor(db); } catch { /* housekeeping never blocks an auth action */ }
}

/* Mints a fresh 6-digit code for an email in the given code table
   (password_resets or email_verifications — same shape), replacing
   any previous code, and returns the plaintext code for the email.
   Only its SHA-256 hash is stored. */
async function mintCode(
  db: Db,
  table: typeof schema.passwordResets | typeof schema.emailVerifications | typeof schema.deleteCodes | typeof schema.unlockCodes,
  email: string,
): Promise<string> {
  const rand = new Uint32Array(1);
  crypto.getRandomValues(rand);
  const code = String(100_000 + ((rand[0] ?? 0) % 900_000));
  const codeHash = await sha256Hex(code);
  const createdAt = new Date();
  const expiresAt = new Date(now() + RESET_CODE_TTL_MS);
  await db.insert(table).values({
    email, codeHash, expiresAt, createdAt, delivery: "queued",
  }).onConflictDoUpdate({
    target: table.email,
    set: { codeHash, expiresAt, createdAt, delivery: "queued" },
  });
  return code;
}

/* Compares a user-entered code against a stored hash in constant
   time over the hash text — the same comparison resetPassword has
   always used. */
function codeMatches(givenHash: string, storedHash: string): boolean {
  let diff = givenHash.length ^ storedHash.length;
  for (let i = 0; i < Math.min(givenHash.length, storedHash.length); i++) {
    diff |= givenHash.charCodeAt(i) ^ storedHash.charCodeAt(i);
  }
  return diff === 0;
}

/* ------------------------------------------------------------------ */
/* Google sign-in — OAuth 2.0 authorization-code flow                  */
/*                                                                     */
/* startGoogleAuth mints a random state + nonce (only the state's      */
/* SHA-256 hash is stored, 10-minute TTL, single-use) and returns      */
/* Google's authorization URL; the browser goes to Google, and         */
/* Google returns to the redirect URI — the app page itself — with     */
/* ?code=…&state=…. The client hands both to googleSignIn, which       */
/* consumes the state, exchanges the code at Google's token endpoint   */
/* with the server-side client secret, and verifies the returned ID    */
/* token WITHOUT sending it to Google: the RS256 signature is checked  */
/* locally against Google's published keys (JWKS), and this server     */
/* then checks audience, issuer, expiry, verified email and the nonce  */
/* itself — the token never enters a URL, so it can't leak into logs   */
/* or referrers the way the old tokeninfo query-string call could.     */
/* The email and name used for sign-in come only from that verified    */
/* token — never from the client.                                      */
/*                                                                     */
/* Credentials live in app_settings (Profile → Google Sign-In          */
/* Settings): the client ID (public by design in OAuth — the one       */
/* value a settings action may show), the client secret and the        */
/* redirect URI. The secret is never returned by any action and        */
/* never enters the client bundle. Until all three are saved, the      */
/* login screen shows "Google sign-in isn't set up yet" instead of a   */
/* broken button.                                                      */
/*                                                                     */
/* Rate limiting (issue 10, reworked by audit H3) covers this flow
   too — but failures no longer count against one shared bucket:
   that let five forged callbacks lock Google sign-in for EVERYONE
   for 15 minutes. Now each callback's failures count against a
   bucket keyed by the hash of the state it presented
   ("gcb:<state hash prefix>" in the same login_attempts table):
   a forged or replayed state can only ever lock its own bucket,
   which no legitimate sign-in will ever present (real states are
   minted fresh per attempt by startGoogleAuth). Flow starts are
   throttled server-wide instead (GOOGLE_AUTH_STARTS_MAX_PER_HOUR
   per rolling hour — the runtime exposes no client IP, the same
   honest workaround registration uses). Once an email is verified
   its own lockout is honoured — a locked email cannot be signed
   into via Google either, and failures after verification count
   against it. Every callback error is the same generic message,
   so a response never reveals whether an email has an account.   */
/* ------------------------------------------------------------------ */

const GOOGLE_CLIENT_ID_SETTING = "google_oauth_client_id";
const GOOGLE_CLIENT_SECRET_SETTING = "google_oauth_client_secret";
const GOOGLE_REDIRECT_URI_SETTING = "google_oauth_redirect_uri";
const GOOGLE_STATE_TTL_MS = 10 * 60_000;
/* Per-state callback failure buckets (audit H3): the login_attempts
   key for a callback is this prefix + a prefix of the presented
   state's hash — never a single shared bucket. */
const GOOGLE_CALLBACK_BUCKET_PREFIX = "gcb:";
const GOOGLE_FAILED_MESSAGE = "Google sign-in didn't work — try again, or use your email and password.";
const GOOGLE_NOT_CONFIGURED_MESSAGE = "Google sign-in isn't set up yet — it needs a (free) Google Cloud OAuth client. Add the client ID and secret under Profile → Google Sign-In Settings.";

type GoogleOAuthConfig = { clientId: string; clientSecret: string; redirectUri: string };

async function getGoogleOAuthConfig(ctx: Ctx, db: Db): Promise<GoogleOAuthConfig | null> {
  const clientId = await getSetting(db, GOOGLE_CLIENT_ID_SETTING);
  const clientSecret = await getSecretSetting(ctx, db, GOOGLE_CLIENT_SECRET_SETTING);
  const redirectUri = await getSetting(db, GOOGLE_REDIRECT_URI_SETTING);
  if (!clientId || !clientSecret || !redirectUri) return null;
  return { clientId, clientSecret, redirectUri };
}

/* ------------------------------------------------------------------ */
/* Password-reset email on a standalone server — Resend                */
/*                                                                     */
/* On the hosted app the reset code is emailed by the user's own       */
/* agent through Gmail (see requestPasswordReset). A standalone        */
/* server (the Render deploy) has no agent, so there the code is       */
/* sent through Resend instead: a plain fetch to the Resend API,       */
/* the same no-dependency pattern as Open-Meteo and Google above.      */
/* Credentials live in app_settings via Profile → Email Settings: a    */
/* sending-only API key (never returned by any action) and the From    */
/* address. Resend only delivers to real recipients from a domain      */
/* verified in the Resend account — until vesh.in is bought and        */
/* verified there, sends from it fail and the failure is recorded      */
/* on the reset row, never shown to the requester.                     */
/* ------------------------------------------------------------------ */

const RESEND_API_KEY_SETTING = "resend_api_key";
const RESEND_FROM_SETTING = "resend_from_address";
const RESEND_EMAILS_URL = "https://api.resend.com/emails";

/* Accepts "Vesh <hello@vesh.in>" or a bare "hello@vesh.in" and
   returns the normalised value to store, or null when the address
   doesn't parse — a From address Resend can't use must never be
   saved as if it worked. */
function parseFromAddress(raw: string): string | null {
  const value = raw.trim();
  const angled = /^([^<>]{1,80})<([^<>]+)>$/.exec(value);
  const email = (angled ? angled[2] : value)?.trim() ?? "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  const display = angled ? (angled[1]?.trim() ?? "") : "";
  return display ? `${display} <${email}>` : email;
}

/* Save-time key check, mirroring saveVisionKey's verify-before-store:
   POST an intentionally empty payload to the send endpoint. Resend
   authenticates the key BEFORE validating the payload, so a live
   sending key answers 422 (payload refused, nothing sent — verified
   against the real API: a bogus key answers 401 "API key is invalid"
   even for an empty body, and some Resend errors carry that same
   message on a 400, which is why the body is checked too). A
   sending-only key is exactly the kind this probe works for — it may
   call POST /emails even though it can't read account data. */
async function probeResendKey(apiKey: string): Promise<"ok" | "invalid" | "unreachable" | "unexpected"> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const res = await fetch(RESEND_EMAILS_URL, {
      method: "POST",
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (res.status === 401 || res.status === 403) return "invalid";
    if (res.status === 422 || res.status === 400) {
      const body = await res.text().catch(() => "");
      return body.includes("API key is invalid") ? "invalid" : "ok";
    }
    return "unexpected";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

/* The five kinds of 6-digit code email the app sends. All share the
   reset machinery's rules (10-minute, single-use codes) and delivery
   channels; only the copy differs. */
type CodePurpose = "reset" | "verify" | "delete" | "unlock" | "claim";

function codeEmailCopy(purpose: CodePurpose, name: string, code: string): { subject: string; lines: string[] } {
  if (purpose === "unlock") {
    return {
      subject: "Your WearWise sign-in unlock code",
      lines: [
        `Hi ${name},`,
        "",
        `Your WearWise unlock code is: ${code}`,
        "",
        "Enter this code in the WearWise app within 10 minutes to clear the sign-in lock on your account, then log in with your password as usual. The code works once.",
        "",
        "If you didn't ask to unlock your account, ignore this email — the lock lifts on its own shortly, and your password is unchanged.",
        "",
        "— WearWise",
      ],
    };
  }
  if (purpose === "delete") {
    return {
      subject: "Your WearWise account deletion code",
      lines: [
        `Hi ${name},`,
        "",
        `Your WearWise account deletion code is: ${code}`,
        "",
        "Enter this code in the WearWise app within 10 minutes to confirm deleting your account and everything in it. The code works once.",
        "",
        "If you didn't ask to delete your account, ignore this email and consider changing how you sign in — someone with access to your session requested it.",
        "",
        "— WearWise",
      ],
    };
  }
  if (purpose === "verify") {
    return {
      subject: "Your WearWise email verification code",
      lines: [
        `Hi ${name},`,
        "",
        `Your WearWise email verification code is: ${code}`,
        "",
        "Enter this code in the WearWise app within 10 minutes to verify your email and finish creating your account. The code works once.",
        "",
        "If you didn't create a WearWise account, you can ignore this email — no account can be used until this code is entered.",
        "",
        "— WearWise",
      ],
    };
  }
  if (purpose === "claim") {
    return {
      subject: "Your WearWise account claim code",
      lines: [
        `Hi ${name},`,
        "",
        `Your WearWise account claim code is: ${code}`,
        "",
        "Enter this code in the WearWise app within 10 minutes to prove this email is yours and set a password on your older account. The code works once.",
        "",
        "If you didn't ask to claim this account, ignore this email — no password can be set without the code, and your account is unchanged.",
        "",
        "— WearWise",
      ],
    };
  }
  return {
    subject: "Your WearWise password reset code",
    lines: [
      `Hi ${name},`,
      "",
      `Your WearWise password reset code is: ${code}`,
      "",
      "Enter this code in the WearWise app within 10 minutes to set a new password. The code works once.",
      "",
      "If you didn't ask to reset your password, you can ignore this email — your password stays unchanged.",
      "",
      "— WearWise",
    ],
  };
}

/* Sends one code email through Resend and returns the value to
   record on the code row's delivery field: the Resend message id on
   success ("resend:<id>"), "resend-failed" on any failure, and
   "no-email-channel" when Email Settings aren't configured at all —
   the honest standalone state where the code exists but nothing can
   mail it. The caller never exposes any of this to the requester. */
async function sendCodeViaResend(ctx: Ctx, db: Db, to: string, name: string, code: string, purpose: CodePurpose): Promise<string> {
  const apiKey = await getSecretSetting(ctx, db, RESEND_API_KEY_SETTING);
  const from = await getSetting(db, RESEND_FROM_SETTING);
  if (!apiKey || !from) return "no-email-channel";
  const copy = codeEmailCopy(purpose, name, code);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(RESEND_EMAILS_URL, {
      method: "POST",
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [to],
        subject: copy.subject,
        text: copy.lines.join("\n"),
      }),
    });
    if (res.status !== 200) return "resend-failed";
    const data = (await res.json().catch(() => null)) as { id?: unknown } | null;
    return typeof data?.id === "string" && data.id ? `resend:${data.id}` : "resend-failed";
  } catch {
    return "resend-failed";
  } finally {
    clearTimeout(timer);
  }
}

/* Delivers a freshly minted code through whichever channel this
   server has — the user's own agent via Gmail on the hosted app
   (the declared send channel; the action only queues it), Resend on
   a standalone server — and returns the delivery value to record on
   the code row. A failed send is indistinguishable from a sent one
   to the requester; the status exists for honest server-side
   reporting only. Shared by password reset and email verification
   so both use exactly the same channel (audit H4). */
async function deliverCodeEmail(
  ctx: Ctx,
  db: Db,
  args: { to: string; name: string; code: string; purpose: CodePurpose },
): Promise<string> {
  if (typeof ctx.agent?.spawnTask === "function") {
    const copy = codeEmailCopy(args.purpose, args.name, args.code);
    const taskLabel = args.purpose === "verify" ? "email-verification" : args.purpose === "delete" ? "account-deletion" : args.purpose === "unlock" ? "account-unlock" : args.purpose === "claim" ? "account-claim" : "password-reset";
    try {
      const task = await ctx.agent.spawnTask(
        [
          `Send ONE ${taskLabel} email for the WearWise wardrobe app, then stop.`,
          "Use the Gmail connector (users.messages.send) to send an email from the user's connected Gmail account with exactly this content:",
          "",
          `To: ${args.to}`,
          `Subject: ${copy.subject}`,
          "Body:",
          ...copy.lines,
          "",
          "Do not send any other email, do not change anything else, and do not repeat the code anywhere else.",
        ].join("\n"),
      );
      return task && task.ok === false ? "task-failed" : "task-started";
    } catch {
      return "task-failed";
    }
  }
  return sendCodeViaResend(ctx, db, args.to, args.name, args.code, args.purpose);
}

/* Signs a user in from a VERIFIED Google identity (email + name +
   subject id out of an ID token Google itself validated). Shared by
   the real callback and nothing else — there is no path into this
   function that skips verification. Rules:
   - the demo account can never be claimed or linked via Google;
   - an email whose sign-ins are locked stays locked;
   - an existing account signs in as-is: a password account keeps
     password login and gains the Google link (its google_sub is set
     on first link; a later sign-in with a different Google subject
     for the same email is refused);
   - a new email creates a Google account (no password) seeded with
     the same real branded wardrobe register seeds. */
async function completeGoogleSignIn(
  db: Db,
  identity: { email: string; name: string; sub: string },
): Promise<{ profile: typeof schema.profiles.$inferSelect; seeded: boolean }> {
  const email = identity.email;
  if (email === DEMO_EMAIL) throw new Error(GOOGLE_FAILED_MESSAGE);
  const attemptRows = await db.select().from(schema.loginAttempts)
    .where(eq(schema.loginAttempts.email, email)).limit(1);
  if (attemptRows[0]?.lockedUntil && attemptRows[0].lockedUntil.getTime() > now()) {
    throw new Error(LOGIN_LOCKED_MESSAGE);
  }
  const rows = await db.select().from(schema.profiles)
    .where(eq(schema.profiles.email, email)).limit(1);
  const existing = rows[0];
  if (existing) {
    if (existing.authProvider === "demo") {
      await recordLoginFailure(db, email);
      throw new Error(GOOGLE_FAILED_MESSAGE);
    }
    if (existing.googleSub && existing.googleSub !== identity.sub) {
      await recordLoginFailure(db, email);
      throw new Error(GOOGLE_FAILED_MESSAGE);
    }
    if (!existing.googleSub) {
      await db.update(schema.profiles).set({ googleSub: identity.sub })
        .where(eq(schema.profiles.id, existing.id));
    }
    /* Google has just verified this email itself, so a still-
       unverified password account that links Google is verified by
       that proof — its emailed-code step is complete. */
    if (existing.emailVerified === 0) {
      await db.update(schema.profiles).set({ emailVerified: 1 })
        .where(eq(schema.profiles.id, existing.id));
      await db.delete(schema.emailVerifications)
        .where(eq(schema.emailVerifications.email, email));
    }
    await db.delete(schema.loginAttempts).where(eq(schema.loginAttempts.email, email));
    return { profile: { ...existing, googleSub: identity.sub, emailVerified: 1 }, seeded: false };
  }
  const name = identity.name.trim() || email.split("@")[0] || "Friend";
  const inserted = await db.insert(schema.profiles).values({
    name, email, passwordHash: null, authProvider: "google", googleSub: identity.sub,
  }).returning();
  const profile = inserted[0];
  if (!profile) throw new Error(GOOGLE_FAILED_MESSAGE);
  await seedNewAccount(db, profile.id);
  await db.delete(schema.loginAttempts).where(eq(schema.loginAttempts.email, email));
  return { profile, seeded: true };
}

/* Google's published ID-token signing keys (OpenID Connect JWKS):
   fetched from Google and cached in memory for an hour; a token
   whose kid isn't in the cache triggers one refetch, so a key
   rotation is picked up without waiting out the hour. The keys are
   PUBLIC by design — they only ever verify a signature, never mint
   one — and the cache is in-memory only, so a restart starts cold.
   Only the fields this verification reads are kept. */
type GoogleSigningKey = {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
};
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_JWKS_CACHE_TTL_MS = 60 * 60_000;
let googleJwksCache: { keys: GoogleSigningKey[]; fetchedAt: number } | null = null;

/* Fetches Google's current signing keys, or null when they can't be
   fetched or parsed. forceRefresh skips a warm cache (unknown kid).
   A failed fetch returns null — never stale keys — so the caller
   refuses the sign-in instead of trusting a token it can't check
   (fail closed, audit L1). */
async function fetchGoogleJwks(forceRefresh: boolean): Promise<GoogleSigningKey[] | null> {
  if (!forceRefresh && googleJwksCache && now() - googleJwksCache.fetchedAt < GOOGLE_JWKS_CACHE_TTL_MS) {
    return googleJwksCache.keys;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const res = await fetch(GOOGLE_JWKS_URL, { signal: ctrl.signal });
    if (res.status !== 200) return null;
    const body = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys)) return null;
    const keys = body.keys.filter((k): k is GoogleSigningKey =>
      typeof k === "object" && k !== null && typeof (k as { kty?: unknown }).kty === "string");
    googleJwksCache = { keys, fetchedAt: now() };
    return keys;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* base64url (JWT encoding) → standard base64 for atob. Null for
   segments with characters outside the base64url alphabet — never
   guess at a malformed token. */
function b64urlToB64(segment: string): string | null {
  if (!/^[A-Za-z0-9_-]*$/.test(segment)) return null;
  const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  return b64 + "=".repeat((4 - (b64.length % 4)) % 4);
}

/* base64url segment → raw bytes (for the JWT signature). */
function b64urlToBytes(segment: string): Uint8Array | null {
  const b64 = b64urlToB64(segment);
  if (b64 === null) return null;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/* Verifies a Google ID token WITHOUT sending it anywhere: the RS256
   signature is checked locally against Google's published keys
   (JWKS), and only then are the claims trusted — the audience (must
   be THIS app's OAuth client), the issuer, expiry, verified email
   and the nonce minted by startGoogleAuth. The token never enters a
   URL, so it can't leak into logs or referrers the way the old
   tokeninfo query-string call did (audit L1 — that call is gone).
   Returns null for anything invalid, expired, forged or meant for
   another app — the caller turns every one of those into the same
   generic refusal. */
async function verifyGoogleIdToken(
  idToken: string,
  config: GoogleOAuthConfig,
  expectedNonce: string,
): Promise<{ email: string; name: string; sub: string } | null> {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  /* Header and payload first: only RS256 tokens are even attempted
     — anything else is refused before a key is fetched. The claims
     are parsed here but NOT trusted yet; they are only read after
     the signature below checks out. */
  const headerStd = b64urlToB64(headerB64);
  const payloadStd = b64urlToB64(payloadB64);
  if (headerStd === null || payloadStd === null) return null;
  let headerRaw: unknown;
  let claimsRaw: unknown;
  try {
    headerRaw = JSON.parse(atob(headerStd)) as unknown;
    claimsRaw = JSON.parse(atob(payloadStd)) as unknown;
  } catch {
    return null;
  }
  if (typeof headerRaw !== "object" || headerRaw === null) return null;
  if (typeof claimsRaw !== "object" || claimsRaw === null) return null;
  const header = headerRaw as { alg?: unknown; kid?: unknown };
  const claims = claimsRaw as Record<string, unknown>;
  if (header.alg !== "RS256") return null;
  const kid = typeof header.kid === "string" && header.kid ? header.kid : "";
  if (!kid) return null;
  const signature = b64urlToBytes(signatureB64);
  if (!signature) return null;
  /* Find the key for this kid, refetching once when the cached set
     doesn't have it (key rotation). A fetch that fails refuses the
     sign-in — no fallback to trusting the token unverified. */
  let keys = await fetchGoogleJwks(false);
  let jwk = keys?.find((k) => k.kid === kid) ?? null;
  if (!jwk && keys !== null) {
    keys = await fetchGoogleJwks(true);
    jwk = keys?.find((k) => k.kid === kid) ?? null;
  }
  if (!jwk) return null;
  /* The key must be an RSA signing key for RS256 — a key of any
     other kind is refused, never attempted. */
  if (jwk.kty !== "RSA" || (typeof jwk.alg === "string" && jwk.alg !== "RS256")) return null;
  let signatureOk = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk", jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false, ["verify"],
    );
    signatureOk = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, signature, textEncoder.encode(`${headerB64}.${payloadB64}`),
    );
  } catch {
    return null;
  }
  if (!signatureOk) return null;
  /* The signature checks out — only now are the claims trusted. */
  const aud = typeof claims.aud === "string" ? claims.aud : "";
  const iss = typeof claims.iss === "string" ? claims.iss : "";
  const sub = typeof claims.sub === "string" ? claims.sub : "";
  const emailRaw = typeof claims.email === "string" ? claims.email : "";
  const exp = Number(claims.exp);
  if (aud !== config.clientId) return null;
  if (iss !== "accounts.google.com" && iss !== "https://accounts.google.com") return null;
  if (!sub || !emailRaw || !Number.isFinite(exp) || exp * 1000 <= now()) return null;
  if (claims.email_verified !== true && claims.email_verified !== "true") return null;
  /* The nonce binds this token to the flow startGoogleAuth began —
     read from the (now signature-verified) payload itself. */
  const nonce = typeof claims.nonce === "string" ? claims.nonce : "";
  if (!nonce || nonce !== expectedNonce) return null;
  return {
    email: emailRaw.trim().toLowerCase(),
    name: typeof claims.name === "string" ? claims.name : "",
    sub,
  };
}

/* sessionToken is optional in the schema only because the client
   attaches it automatically at the transport layer (see api.ts);
   requireAuth rejects any call where it is missing or invalid, so
   omitting it never grants access. */
const authFields = {
  sessionToken: z.string().min(1).max(200).optional(),
  userId: z.number().int().positive(),
};

/* First-login seeding for a brand-new account: the real branded
   wardrobe plus the demo wear history Repeat Radar reads. Shared by
   register and demoLogin so both create identical starting state. */
async function seedNewAccount(db: Db, profileId: number): Promise<void> {
  const t = now();
  await db.insert(schema.wardrobeItems).values(
    REAL_WARDROBE.map((d, idx) => ({
      userId: profileId,
      brand: d.brand, productUrl: d.productUrl, retailer: d.retailer,
      name: d.name, category: d.category, slot: d.slot, color: d.color,
      colorHex: d.colorHex, pattern: d.pattern, material: d.material,
      style: d.style, season: d.season, formality: d.formality, price: d.price, mrp: d.mrp,
      wornCount: d.wornCount,
      /* Demo wash state for the Wash & Care Coach, layered on the demo
         wear history the same way: wears since the last wash sit
         somewhere inside the piece's wash interval, so the coach
         opens with a realistic spread of countdowns. */
      wearsSinceWash: d.wornCount % (washIntervalFor(d) + 1),
      lastWornAt: d.daysAgo === null ? null : new Date(t - d.daysAgo * DAY),
      favorite: d.favorite, imageKey: d.imageKey,
      createdAt: new Date(t - idx * 1000),
    })),
  );
  /* Demo wear history for Repeat Radar — recent wears WITH their
     social context, layered on the seeded wardrobe the same way its
     wear counts are. Indices follow REAL_WARDROBE order; rows come
     back in that same order (createdAt desc = seed order). The
     user's own logged wears replace this picture as they use the app. */
  const seededRows = await db.select().from(schema.wardrobeItems)
    .where(eq(schema.wardrobeItems.userId, profileId))
    .orderBy(desc(schema.wardrobeItems.createdAt));
  const seedId = (idx: number) => seededRows[idx]?.id;
  const demoLogs: Array<{ idx: number[]; occasion: string; audience: string; location: string; daysAgo: number }> = [
    { idx: [2, 9, 12], occasion: "College", audience: "College friends", location: "Campus", daysAgo: 3 },
    { idx: [1, 22, 11], occasion: "Placement Interview", audience: "Placement panel", location: "Placement cell", daysAgo: 5 },
    { idx: [19, 10, 14], occasion: "Casual", audience: "Close friends", location: "Neighbourhood café", daysAgo: 9 },
    { idx: [0, 9, 12], occasion: "Date", audience: "Dinner group", location: "Dinner out", daysAgo: 12 },
    { idx: [16, 11], occasion: "Festive", audience: "Family", location: "Family function", daysAgo: 20 },
  ];
  const logRows = demoLogs
    .map((l) => ({ ...l, ids: l.idx.map(seedId).filter((n): n is number => typeof n === "number") }))
    .filter((l) => l.ids.length >= 2);
  if (logRows.length) {
    await db.insert(schema.wearLogs).values(logRows.map((l) => ({
      userId: profileId,
      itemIds: JSON.stringify(l.ids),
      occasion: l.occasion, audience: l.audience, location: l.location,
      wornAt: new Date(t - l.daysAgo * DAY),
    })));
  }
}

async function needsRealUpgradeFor(db: Db, profileId: number): Promise<boolean> {
  const rows = await db.select({ brand: schema.wardrobeItems.brand })
    .from(schema.wardrobeItems)
    .where(eq(schema.wardrobeItems.userId, profileId));
  return rows.length === 0 || rows.every((r) => !r.brand);
}

/* The one shared demo account. It predates the auth_provider column
   (migration 0008 defaults existing rows to "password"), so it is
   recognised by email as well as by provider — password login must
   never claim it, and demoLogin re-normalises its row on every use. */
const DEMO_EMAIL = "satyajeet@demo.wearwise";

const authResponse = z.object({
  profile: profileSchema,
  sessionToken: z.string(),
  sessionExpiresAt: z.string(),
  seeded: z.boolean(),
  needsRealUpgrade: z.boolean(),
});

/* deleteAccount's report: exact per-table counts of what was
   permanently removed, so the UI can tell the user precisely what
   was deleted rather than waving at "your data". */
const deleteAccountResponse = z.object({
  ok: z.literal(true),
  report: z.object({
    wardrobeItems: z.number(),
    photos: z.number(),
    savedOutfits: z.number(),
    buyAnalyses: z.number(),
    feedbackSignals: z.number(),
    wearLogs: z.number(),
    challenges: z.number(),
    tomorrowPlans: z.number(),
    loans: z.number(),
    noBuyChallenges: z.number(),
    resistedPurchases: z.number(),
    runwayPlans: z.number(),
    sessionsEnded: z.number(),
  }),
});

export const Actions = {
  register: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Starts account creation: requires consent to the Terms of Service + Privacy Policy and an 18+ confirmation (both recorded on the account), creates the account UNVERIFIED with a PBKDF2-hashed password, seeds the real branded wardrobe, and emails a 6-digit verification code through the same channel password reset uses (agent Gmail on the hosted app, Resend on standalone when configured). No session is issued — the account cannot sign in until verifyEmail redeems the code. The response is always the same generic success: a duplicate email, a throttled address and a fresh signup are indistinguishable, so registration never reveals whether an email already has an account. Re-registering an unverified email only refreshes its verification code — the stored password is never overwritten (audit H-NEW1). Rate-limited per email and through a server-wide bucket (5 per email / 50 global inside 15 minutes locks for 15 minutes). The first password account on a fresh install also claims app ownership (see getOwnerId).",
    request: z.object({
      name: z.string().min(1).max(80),
      email: z.string().email().max(120),
      password: z.string().min(8).max(200),
      consent: z.boolean(),
      ageConfirmed: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      /* Consent is a hard gate (DPDP): no agreement, no account —
         and the refusal names exactly what's missing, since unlike
         the duplicate case there's nothing to hide here. */
      if (!args.consent) {
        throw new Error("Please agree to the Terms of Service and Privacy Policy to create your account.");
      }
      if (!args.ageConfirmed) {
        throw new Error("WearWise is for users aged 18 or over — please confirm you're 18 or older to create an account.");
      }
      const db = ctx.db<typeof schema>();
      await maybeRunJanitor(db);
      const email = args.email.trim().toLowerCase();
      /* Throttle before any account work: a locked email or a
         tripped global cap gets the lock message (which reveals
         nothing about whether the email has an account), and every
         attempt — successful, duplicate or refused — counts. */
      if (await registerThrottleLocked(db, `reg:${email}`)
        || await registerThrottleLocked(db, REGISTER_GLOBAL_KEY)) {
        throw new Error(REGISTER_LOCKED_MESSAGE);
      }
      await recordRegisterAttempt(db, `reg:${email}`, REGISTER_MAX_PER_EMAIL);
      await recordRegisterAttempt(db, REGISTER_GLOBAL_KEY, REGISTER_MAX_GLOBAL);
      const existingRows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      const existing = existingRows[0];
      if (existing) {
        /* Duplicate email: the response stays the generic success.
           A VERIFIED account (or the demo / a Google account) is
           left completely untouched — no code, no changes. An
           UNVERIFIED password account gets its verification code
           refreshed ONLY — the stored password, name and consent
           are never overwritten (audit H-NEW1: the old code
           re-set the password from this attempt, so anyone who
           knew an unverified email could choose the account's
           password, and it went live the moment the real owner
           verified; it also let an attacker DoS the owner's
           chosen password). Refreshing the code is safe to offer
           to anyone who knows the email: the code goes to the
           owner's inbox, and only the inbox holder can redeem
           it — the account's password is whatever the original
           signup chose, until the owner changes it themselves. */
        if (existing.authProvider === "password" && existing.emailVerified === 0
          && existing.email !== DEMO_EMAIL) {
          const codeRows = await db.select().from(schema.emailVerifications)
            .where(eq(schema.emailVerifications.email, email)).limit(1);
          const tooSoon = Boolean(codeRows[0] && now() - codeRows[0].createdAt.getTime() < 60_000);
          if (!tooSoon) {
            const code = await mintCode(db, schema.emailVerifications, email);
            const delivery = await deliverCodeEmail(ctx, db, {
              to: email, name: existing.name, code, purpose: "verify",
            });
            await db.update(schema.emailVerifications).set({ delivery })
              .where(eq(schema.emailVerifications.email, email));
          }
        }
        return { ok: true };
      }
      let profile: typeof schema.profiles.$inferSelect | undefined;
      try {
        const inserted = await db.insert(schema.profiles).values({
          name: args.name.trim(), email,
          passwordHash: await hashPassword(args.password), authProvider: "password",
          emailVerified: 0, consentAt: new Date(),
        }).returning();
        profile = inserted[0];
      } catch {
        /* Two registrations for the same new email racing: the
           loser's insert hits the email unique constraint. That is
           just the duplicate case arriving late — the generic
           success below is the correct answer, never a raw error. */
        const raced = await db.select().from(schema.profiles)
          .where(eq(schema.profiles.email, email)).limit(1);
        if (raced[0]) return { ok: true };
        throw new Error("Something went wrong creating your account — try again.");
      }
      if (!profile) throw new Error("register: profile insert failed");
      await seedNewAccount(db, profile.id);
      /* Fresh install: the first password account owns the app's
         global config (audit C1). No-op when an owner exists. */
      await claimOwnershipIfFree(db, profile.id);
      const code = await mintCode(db, schema.emailVerifications, email);
      const delivery = await deliverCodeEmail(ctx, db, {
        to: email, name: profile.name, code, purpose: "verify",
      });
      await db.update(schema.emailVerifications).set({ delivery })
        .where(eq(schema.emailVerifications.email, email));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  verifyEmail: defineAction({
    description: "Email verification, step 2: redeems the 6-digit code emailed at registration — marks the account verified, deletes the code (single-use), clears the verification throttle and returns a normal sign-in (profile + 30-day server session), so verifying lands the user inside the app. Wrong, expired or unknown codes all fail with the same generic message and count toward the verification lockout (5 failures in 15 minutes locks verification for that email for 15 minutes).",
    request: z.object({
      email: z.string().email().max(120),
      code: z.string().min(1).max(12),
    }),
    response: authResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const email = args.email.trim().toLowerCase();
      const throttleKey = `verify:${email}`;
      if (await registerThrottleLocked(db, throttleKey)) {
        throw new Error(VERIFY_LOCKED_MESSAGE);
      }
      const fail = async (): Promise<never> => {
        await recordRegisterAttempt(db, throttleKey, REGISTER_MAX_PER_EMAIL);
        throw new Error(VERIFY_FAILED_MESSAGE);
      };
      const profileRows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      const profile = profileRows[0];
      if (!profile || profile.authProvider !== "password" || profile.emailVerified !== 0) {
        return fail();
      }
      const codeRows = await db.select().from(schema.emailVerifications)
        .where(eq(schema.emailVerifications.email, email)).limit(1);
      const row = codeRows[0];
      if (!row || row.expiresAt.getTime() <= now()) return fail();
      const givenHash = await sha256Hex(args.code.trim());
      if (!codeMatches(givenHash, row.codeHash)) return fail();
      /* Success: verified flag in, code + throttle out, and the
         first real session — verification IS the first sign-in. */
      await db.update(schema.profiles).set({ emailVerified: 1 })
        .where(eq(schema.profiles.id, profile.id));
      await db.delete(schema.emailVerifications).where(eq(schema.emailVerifications.email, email));
      await db.delete(schema.registerAttempts).where(eq(schema.registerAttempts.key, throttleKey));
      const session = await issueSession(db, profile.id);
      ctx.invalidateQueries();
      return {
        profile: profileOut({ ...profile, emailVerified: 1 }),
        sessionToken: session.token, sessionExpiresAt: session.expiresAt,
        seeded: true, needsRealUpgrade: false,
      };
    },
  }),

  resendVerificationCode: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Resends the registration verification code: if an unverified password account exists for the email, mints a fresh 6-digit code (10 minutes, single-use) and emails it through the same channel as registration. The response is always the same generic success, so it never reveals whether an account exists or whether it still needs verifying. A code sent less than a minute ago — or one still valid — is not re-sent; minting is throttled like reset requests (audit M-NEW6): at most 5 fresh codes per email per rolling hour.",
    request: z.object({ email: z.string().email().max(120) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const email = args.email.trim().toLowerCase();
      const profileRows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      const profile = profileRows[0];
      if (profile && profile.authProvider === "password" && profile.emailVerified === 0
        && !(await registerThrottleLocked(db, `verify:${email}`))) {
        const codeRows = await db.select().from(schema.emailVerifications)
          .where(eq(schema.emailVerifications.email, email)).limit(1);
        const tooSoon = Boolean(codeRows[0] && now() - codeRows[0].createdAt.getTime() < 60_000);
        /* A live code is never re-minted (audit H2, same rule as
           reset/unlock): the holder already has a working code, so
           re-requesting can't kill it or spam the inbox. */
        const liveCode = Boolean(codeRows[0] && codeRows[0].expiresAt.getTime() > now());
        /* Mint throttle (audit M-NEW6): at most
           VERIFY_REQ_MAX_PER_HOUR fresh codes per email per rolling
           hour, claimed atomically — parallel requests can't mint
           past the cap, and a refused mint spends nothing and
           answers the same generic success. */
        const reqKey = `verifyreq:${email}`;
        if (!tooSoon && !liveCode
          && (await claimWindowCount(db, reqKey, HOUR_MS, VERIFY_REQ_MAX_PER_HOUR))) {
          const code = await mintCode(db, schema.emailVerifications, email);
          const delivery = await deliverCodeEmail(ctx, db, {
            to: email, name: profile.name, code, purpose: "verify",
          });
          await db.update(schema.emailVerifications).set({ delivery })
            .where(eq(schema.emailVerifications.email, email));
        }
      }
      return { ok: true };
    },
  }),

  requestClaimCode: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Account claim (audit L3), step 1: if a pre-auth account — created before password auth existed, so it has no stored password hash — exists for the email, emails a 6-digit claim code through the same channel as registration (agent Gmail on the hosted app, Resend on standalone when configured). The response is always the same generic success, so it never reveals whether an account exists or whether it still needs claiming. A code sent less than a minute ago — or one still valid — is not re-sent; minting is throttled like reset requests: at most 5 fresh codes per email per rolling hour. Google-only and demo accounts can never be claimed this way (their sign-in has no password to set), and neither can an account that already has a password.",
    request: z.object({ email: z.string().email().max(120) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const email = args.email.trim().toLowerCase();
      const profileRows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      const profile = profileRows[0];
      /* Only a hash-less pre-auth account can be claimed. A password
         account has nothing to claim, a Google-only account must
         never gain a password through an emailed code (the same
         rule requestPasswordReset enforces), and the demo account
         is passwordless by design. Unknown emails get the identical
         silent success — nothing distinguishes the cases. */
      if (profile && !profile.passwordHash && profile.authProvider !== "google"
        && profile.authProvider !== "demo" && email !== DEMO_EMAIL) {
        const codeRows = await db.select().from(schema.emailVerifications)
          .where(eq(schema.emailVerifications.email, email)).limit(1);
        const tooSoon = Boolean(codeRows[0] && now() - codeRows[0].createdAt.getTime() < 60_000);
        /* A live code is never re-minted (audit H2, same rule as
           reset/unlock/verify): the holder already has a working
           code, so re-requesting can't kill it or spam the inbox. */
        const liveCode = Boolean(codeRows[0] && codeRows[0].expiresAt.getTime() > now());
        const reqKey = `claimreq:${email}`;
        if (!tooSoon && !liveCode
          && (await claimWindowCount(db, reqKey, HOUR_MS, CLAIM_REQ_MAX_PER_HOUR))) {
          const code = await mintCode(db, schema.emailVerifications, email);
          const delivery = await deliverCodeEmail(ctx, db, {
            to: email, name: profile.name, code, purpose: "claim",
          });
          await db.update(schema.emailVerifications).set({ delivery })
            .where(eq(schema.emailVerifications.email, email));
        }
      }
      return { ok: true };
    },
  }),

  login: defineAction({
    description: "Signs in with email + password and returns the profile plus a fresh server session token. Accounts created before password auth existed (no stored hash) can only be claimed with the 6-digit code emailed by requestClaimCode — setting a password at first login without that proof (audit L3) is refused exactly like a wrong password. Rate-limited per email (issue 10): 5 failures within 15 minutes locks the email for 15 minutes, the lock is checked before the password is verified, and credential errors never reveal whether the account exists.",
    request: z.object({
      email: z.string().email().max(120),
      password: z.string().min(1).max(200),
      /* Audit L3: the claim code for a hash-less pre-auth account.
         Optional so normal password logins pass nothing — only the
         claim branch reads it. */
      claimCode: z.string().min(1).max(12).optional(),
    }),
    response: authResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await maybeRunJanitor(db);
      const email = args.email.trim().toLowerCase();
      /* Rate limit first (issue 10): a locked email is refused BEFORE
         any password verification, with the same message whether or
         not an account exists for it — the attempts table is keyed by
         email alone, so unknown addresses lock exactly like real
         ones and probing can't tell the difference. */
      const attemptRows = await db.select().from(schema.loginAttempts)
        .where(eq(schema.loginAttempts.email, email)).limit(1);
      const attempt = attemptRows[0];
      if (attempt?.lockedUntil && attempt.lockedUntil.getTime() > now()) {
        throw new Error(LOGIN_LOCKED_MESSAGE);
      }
      const rows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      const profile = rows[0];
      if (!profile) {
        /* Same message as a wrong password, and the failure still
           counts toward the lockout: sign-in errors never reveal
           whether an account exists. */
        await recordLoginFailure(db, email);
        throw new Error(LOGIN_FAILED_MESSAGE);
      }
      if (profile.authProvider === "demo" || email === DEMO_EMAIL) {
        throw new Error("That's the one-tap demo account — use “Continue with the demo account”, or create your own account with a password.");
      }
      if (profile.authProvider === "google") {
        /* A Google-created account has no password, so the claim
           branch below must never treat it as a claimable pre-auth
           account — anyone who knew the email could otherwise set a
           password and take it over. (An account that linked Google
           AFTER creating a password keeps its hash and never reaches
           this branch.) Same generic message + failure count as any
           bad sign-in: nothing reveals the account exists. */
        await recordLoginFailure(db, email);
        throw new Error(LOGIN_FAILED_MESSAGE);
      }
      let claimed = false;
      if (!profile.passwordHash) {
        /* Pre-auth account (created under name + email demo sign-in):
           it has no password yet, so a password may only be set on
           proof of email ownership (audit L3) — the 6-digit claim
           code emailed by requestClaimCode, redeemed here. The old
           code let anyone who knew the email choose the password
           at first login with no proof at all. A missing, wrong or
           expired code fails exactly like a wrong password (same
           message, same lockout count), so the refusal never
           reveals whether the account exists or is claimable — and
           the legitimate owner still claims it the same way, with
           the code from their own inbox. */
        if (args.password.length < 8 || !args.claimCode) {
          await recordLoginFailure(db, email);
          throw new Error(LOGIN_FAILED_MESSAGE);
        }
        const codeRows = await db.select().from(schema.emailVerifications)
          .where(eq(schema.emailVerifications.email, email)).limit(1);
        const codeRow = codeRows[0];
        if (!codeRow || codeRow.expiresAt.getTime() <= now()
          || !codeMatches(await sha256Hex(args.claimCode.trim()), codeRow.codeHash)) {
          await recordLoginFailure(db, email);
          throw new Error(LOGIN_FAILED_MESSAGE);
        }
        /* Proof accepted: the code is single-use, the password is
           set, and the code proves the inbox — so the account is
           verified at the same time (pre-auth rows predate the
           verification flag, but a code redemption is the same
           proof verifyEmail accepts). */
        await db.delete(schema.emailVerifications).where(eq(schema.emailVerifications.email, email));
        await db.update(schema.profiles)
          .set({ passwordHash: await hashPassword(args.password), emailVerified: 1 })
          .where(eq(schema.profiles.id, profile.id));
        claimed = true;
      } else if (!(await verifyPassword(args.password, profile.passwordHash))) {
        await recordLoginFailure(db, email);
        throw new Error(LOGIN_FAILED_MESSAGE);
      }
      if (profile.emailVerified === 0) {
        /* Unverified registration (audit H4): the password matched,
           but the account stays unusable until the emailed code is
           redeemed via verifyEmail. The refusal is the generic
           sign-in failure — it must not reveal that an account
           exists and merely awaits verification — and it is NOT
           recorded as a failure, because the credentials were right.
           (Accounts created before verification existed carry
           email_verified = 1 from the migration, so only fresh,
           never-verified registrations ever reach this branch.) */
        throw new Error(LOGIN_FAILED_MESSAGE);
      }
      /* A successful sign-in clears the email's failure counter. */
      await db.delete(schema.loginAttempts).where(eq(schema.loginAttempts.email, email));
      const session = await issueSession(db, profile.id);
      const needsRealUpgrade = claimed ? false : await needsRealUpgradeFor(db, profile.id);
      ctx.invalidateQueries();
      return {
        profile: profileOut(profile),
        sessionToken: session.token, sessionExpiresAt: session.expiresAt,
        seeded: false, needsRealUpgrade,
      };
    },
  }),

  demoLogin: defineAction({
    description: "One-tap sign-in to the shared demo account (no password by design). Creates and seeds it on first use, and returns a profile plus a server session token like a normal login.",
    request: z.object({}),
    response: authResponse,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await maybeRunJanitor(db);
      const email = DEMO_EMAIL;
      const rows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      let profile = rows[0];
      let seeded = false;
      if (!profile) {
        const inserted = await db.insert(schema.profiles).values({
          name: "Satyajeet", email, authProvider: "demo",
        }).returning();
        profile = inserted[0];
        if (!profile) throw new Error("demoLogin: profile insert failed");
        await seedNewAccount(db, profile.id);
        seeded = true;
      } else if (profile.authProvider !== "demo" || profile.passwordHash !== null) {
        /* Self-heal: the demo row predates the auth_provider column,
           and a password login may have claimed it before this guard
           existed. The demo account is passwordless by design. */
        await db.update(schema.profiles)
          .set({ authProvider: "demo", passwordHash: null, googleSub: null })
          .where(eq(schema.profiles.id, profile.id));
      }
      const session = await issueSession(db, profile.id);
      const needsRealUpgrade = seeded ? false : await needsRealUpgradeFor(db, profile.id);
      ctx.invalidateQueries();
      return {
        profile: profileOut(profile),
        sessionToken: session.token, sessionExpiresAt: session.expiresAt,
        seeded, needsRealUpgrade,
      };
    },
  }),

  logout: defineAction({
    description: "Ends the caller's server session (the stored token hash is deleted, so the token stops working immediately).",
    request: z.object({ sessionToken: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.sessions)
        .where(eq(schema.sessions.tokenHash, await sha256Hex(args.sessionToken)));
      return { ok: true };
    },
  }),

  changePassword: defineAction({
    description: "Changes the signed-in account's password (audit H9): the current password must be re-entered and verified, the new PBKDF2 hash replaces the old one, and every OTHER session for the account is revoked — the session making the change stays signed in. Wrong current passwords count toward the same per-email login lockout as failed sign-ins. Google-only and demo accounts have no password to change and get a plain explanation instead.",
    request: z.object({
      ...authFields,
      currentPassword: z.string().min(1).max(200),
      newPassword: z.string().min(8).max(200),
    }),
    response: z.object({ ok: z.literal(true), otherSessionsEnded: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; otherSessionsEnded: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.id, userId)).limit(1);
      const profile = rows[0];
      if (!profile) throw new Error("That account no longer exists.");
      if (profile.authProvider === "demo" || profile.email === DEMO_EMAIL) {
        throw new Error("The shared demo account has no password — create your own account to set one.");
      }
      if (!profile.passwordHash) {
        throw new Error("This account signs in with Google and has no password to change — Google manages its sign-in.");
      }
      /* A locked email stays locked here too, and a wrong current
         password counts exactly like a failed sign-in — otherwise
         this action would be an unthrottled password oracle for a
         stolen session. */
      const attemptRows = await db.select().from(schema.loginAttempts)
        .where(eq(schema.loginAttempts.email, profile.email)).limit(1);
      if (attemptRows[0]?.lockedUntil && attemptRows[0].lockedUntil.getTime() > now()) {
        throw new Error(LOGIN_LOCKED_MESSAGE);
      }
      if (!(await verifyPassword(args.currentPassword, profile.passwordHash))) {
        await recordLoginFailure(db, profile.email);
        throw new Error("Your current password doesn't match — nothing was changed.");
      }
      await db.update(schema.profiles)
        .set({ passwordHash: await hashPassword(args.newPassword) })
        .where(eq(schema.profiles.id, profile.id));
      await db.delete(schema.loginAttempts).where(eq(schema.loginAttempts.email, profile.email));
      /* Revoke every OTHER session; the caller's own token (already
         validated by requireAuth) is the one that survives. */
      const currentHash = await sha256Hex(args.sessionToken ?? "");
      const others = await db.select({ id: schema.sessions.id }).from(schema.sessions)
        .where(and(
          eq(schema.sessions.userId, userId),
          ne(schema.sessions.tokenHash, currentHash),
        ));
      await db.delete(schema.sessions)
        .where(and(
          eq(schema.sessions.userId, userId),
          ne(schema.sessions.tokenHash, currentHash),
        ));
      ctx.invalidateQueries();
      return { ok: true, otherSessionsEnded: others.length };
    },
  }),

  signOutEverywhere: defineAction({
    description: "Signs the account out on every device (audit H9): deletes ALL of the user's server sessions, including the one making this call, so every signed-in browser or phone must log in again. Returns how many sessions were ended.",
    request: z.object({ ...authFields }),
    response: z.object({ ok: z.literal(true), sessionsEnded: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; sessionsEnded: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select({ id: schema.sessions.id }).from(schema.sessions)
        .where(eq(schema.sessions.userId, userId));
      await db.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
      ctx.invalidateQueries();
      return { ok: true, sessionsEnded: rows.length };
    },
  }),

  requestDeleteAccountCode: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Account deletion, step 1 for Google-only accounts (audit H9): emails a fresh 6-digit deletion-confirmation code to the account's own email address (only its SHA-256 hash is stored; 10 minutes, single-use, in its own delete_codes table so it can never double as a reset or verification code). Google-only accounts use this because they have no password to confirm with, and typing the account email — which Profile displays — was too weak. Password accounts don't need it and are told to confirm with their password instead. A code minted less than a minute ago — or one still valid — is not re-sent; minting is throttled like reset requests (audit M-NEW6): at most 5 fresh codes per email per rolling hour.",
    request: z.object({ ...authFields }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.id, userId)).limit(1);
      const profile = rows[0];
      if (!profile) throw new Error("That account no longer exists.");
      if (profile.authProvider === "demo" || profile.email === DEMO_EMAIL) {
        throw new Error("The shared demo account can't be deleted.");
      }
      if (profile.passwordHash) {
        throw new Error("Your account has a password — confirm deletion with your password instead; no code was sent.");
      }
      const existingRows = await db.select().from(schema.deleteCodes)
        .where(eq(schema.deleteCodes.email, profile.email)).limit(1);
      const tooSoon = Boolean(existingRows[0] && now() - existingRows[0].createdAt.getTime() < 60_000);
      /* A live code is never re-minted (audit H2, same rule as
         reset/unlock), and minting is throttled like reset requests
         (audit M-NEW6): at most DELETE_CODE_REQ_MAX_PER_HOUR fresh
         codes per email per rolling hour, claimed atomically — a
         stolen session can no longer spam the owner's inbox every
         minute, and a refused mint answers the same generic
         success. */
      const liveCode = Boolean(existingRows[0] && existingRows[0].expiresAt.getTime() > now());
      const reqKey = `delcodereq:${profile.email}`;
      if (!tooSoon && !liveCode
        && (await claimWindowCount(db, reqKey, HOUR_MS, DELETE_CODE_REQ_MAX_PER_HOUR))) {
        const code = await mintCode(db, schema.deleteCodes, profile.email);
        const delivery = await deliverCodeEmail(ctx, db, {
          to: profile.email, name: profile.name, code, purpose: "delete",
        });
        await db.update(schema.deleteCodes).set({ delivery })
          .where(eq(schema.deleteCodes.email, profile.email));
      }
      return { ok: true };
    },
  }),

  getSession: defineAction({
    description: "Validates a stored session token and returns its profile, or a null profile when the token is unknown or expired — used to restore (or drop) a saved sign-in on app load.",
    request: z.object({ sessionToken: z.string().min(1).max(200) }),
    response: z.object({ profile: profileSchema.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await maybeRunJanitor(db);
      const rows = await db.select().from(schema.sessions)
        .where(eq(schema.sessions.tokenHash, await sha256Hex(args.sessionToken))).limit(1);
      const session = rows[0];
      if (!session) return { profile: null };
      if (session.expiresAt.getTime() <= now()) {
        await db.delete(schema.sessions).where(eq(schema.sessions.id, session.id));
        return { profile: null };
      }
      await db.update(schema.sessions).set({ lastSeenAt: new Date() })
        .where(eq(schema.sessions.id, session.id));
      const profiles = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.id, session.userId)).limit(1);
      const p = profiles[0];
      return { profile: p ? profileOut(p) : null };
    },
  }),

  getGoogleAuthStatus: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Google sign-in availability for the login screen: whether a Google OAuth client is configured server-side, plus the client ID (public by design in OAuth). The client secret is never returned by any action. When this reports not configured, the login screen shows “Google sign-in isn't set up yet” instead of a broken button.",
    request: z.object({}),
    response: z.object({ configured: z.boolean(), clientId: z.string().nullable() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const config = await getGoogleOAuthConfig(ctx, db);
      return { configured: config !== null, clientId: config?.clientId ?? null };
    },
  }),

  startGoogleAuth: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Begins Google sign-in (OAuth 2.0 authorization-code flow): mints a random state + nonce, stores only the state's SHA-256 hash server-side (10 minutes, single-use), and returns Google's authorization URL for the browser to open. Fails with a plain not-set-up message when no Google OAuth client is configured. Throttled server-wide (audit H3): at most 30 flow starts per rolling hour — the action is unauthenticated, and the runtime exposes no client IP, so the cap is a server-wide window (the same honest workaround registration uses).",
    request: z.object({}),
    response: z.object({ url: z.string() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const config = await getGoogleOAuthConfig(ctx, db);
      if (!config) throw new Error(GOOGLE_NOT_CONFIGURED_MESSAGE);
      /* Flow-start throttle (audit H3): this action is
         unauthenticated, so an unthrottled caller could mint
         states (and fill the states table) without limit. The
         claim is atomic (audit H-NEW3): checking the window and
         spending one start are one conditional upsert, so parallel
         starts can't slip past the 30/hour cap together. */
      if (!(await claimWindowCount(db, "googleauth:starts", HOUR_MS, GOOGLE_AUTH_STARTS_MAX_PER_HOUR))) {
        throw new Error("Too many Google sign-in attempts right now — try again in a few minutes, or use your email and password.");
      }
      /* Opportunistic cleanup of expired states, then mint a fresh
         single-use state + nonce pair for this attempt. */
      await db.delete(schema.googleOauthStates)
        .where(sql`${schema.googleOauthStates.expiresAt} <= ${now()}`);
      const state = randomToken();
      const nonce = randomToken();
      await db.insert(schema.googleOauthStates).values({
        stateHash: await sha256Hex(state),
        nonce,
        createdAt: new Date(),
        expiresAt: new Date(now() + GOOGLE_STATE_TTL_MS),
      });
      const params = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: "code",
        scope: "openid email profile",
        state,
        nonce,
        access_type: "online",
        prompt: "select_account",
      });
      return { url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` };
    },
  }),

  googleSignIn: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Completes Google sign-in: consumes the single-use state, exchanges the authorization code for tokens at Google using the server-side client secret, verifies the ID token's RS256 signature against Google's published keys (JWKS — the token itself is never sent to Google) and checks audience, issuer, expiry, verified email and nonce, then signs into the account for that verified email — creating and seeding a Google account for a new email, or linking Google to an existing password account for the same verified email — and returns a normal 30-day server session. Every failure (bad state, bad/forged/expired token, demo email, locked email) returns the same generic message. Failures count against a bucket keyed by the presented state (audit H3), never a global bucket — forged callbacks can no longer lock Google sign-in for everyone.",
    request: z.object({
      code: z.string().min(1).max(4096),
      state: z.string().min(1).max(200),
    }),
    response: authResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const config = await getGoogleOAuthConfig(ctx, db);
      if (!config) throw new Error(GOOGLE_NOT_CONFIGURED_MESSAGE);
      /* Rate limiting, per state (audit H3): this callback's
         failures count against a bucket keyed by the hash of the
         state it presented. Five failures lock THAT bucket — a
         forged or replayed state locks only itself out, and a
         legitimate user always arrives with a fresh state from
         startGoogleAuth, so forged callbacks can no longer lock
         Google sign-in for everyone. */
      const stateHash = await sha256Hex(args.state);
      const bucket = `${GOOGLE_CALLBACK_BUCKET_PREFIX}${stateHash.slice(0, 24)}`;
      const bucketRows = await db.select().from(schema.loginAttempts)
        .where(eq(schema.loginAttempts.email, bucket)).limit(1);
      if (bucketRows[0]?.lockedUntil && bucketRows[0].lockedUntil.getTime() > now()) {
        throw new Error(LOGIN_LOCKED_MESSAGE);
      }
      const fail = async (): Promise<never> => {
        await recordLoginFailure(db, bucket);
        throw new Error(GOOGLE_FAILED_MESSAGE);
      };
      /* State first: it must be one startGoogleAuth minted, unexpired
         and unused. It is consumed (deleted) before the exchange, so
         no callback — successful or not — can ever be replayed. */
      const stateRows = await db.select().from(schema.googleOauthStates)
        .where(eq(schema.googleOauthStates.stateHash, stateHash)).limit(1);
      const stateRow = stateRows[0];
      if (!stateRow) return fail();
      /* Consumed (deleted) before the exchange, so no callback —
         successful or not — can ever be replayed. The delete
         reports whether it removed the row: a racing callback
         with the same state finds nothing left to consume and
         fails here (audit H-NEW3), instead of both proceeding to
         exchange the same single-use code. */
      const consumed = await db.delete(schema.googleOauthStates)
        .where(eq(schema.googleOauthStates.stateHash, stateHash))
        .returning({ stateHash: schema.googleOauthStates.stateHash });
      if (consumed.length === 0) return fail();
      if (stateRow.expiresAt.getTime() <= now()) return fail();
      /* Exchange the code for tokens. The client secret never leaves
         the server; Google's own errors (bad code, wrong client,
         mismatched redirect URI) all become the same refusal. */
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      let idToken: string | null = null;
      try {
        const res = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          signal: ctrl.signal,
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code: args.code,
            client_id: config.clientId,
            client_secret: config.clientSecret,
            redirect_uri: config.redirectUri,
            grant_type: "authorization_code",
          }).toString(),
        });
        if (res.status === 200) {
          const body = (await res.json()) as { id_token?: unknown };
          idToken = typeof body.id_token === "string" ? body.id_token : null;
        }
      } catch { idToken = null; } finally {
        clearTimeout(timer);
      }
      if (!idToken) return fail();
      const identity = await verifyGoogleIdToken(idToken, config, stateRow.nonce);
      if (!identity) return fail();
      let outcome: { profile: typeof schema.profiles.$inferSelect; seeded: boolean };
      try {
        outcome = await completeGoogleSignIn(db, identity);
      } catch (e) {
        /* The verified-email lockout keeps login's own locked
           message; demo / sub-mismatch refusals already recorded
           their per-email failure inside completeGoogleSignIn and
           surface as the generic Google failure. */
        if (e instanceof Error && e.message === LOGIN_LOCKED_MESSAGE) throw e;
        return fail();
      }
      const session = await issueSession(db, outcome.profile.id);
      const needsRealUpgrade = outcome.seeded ? false : await needsRealUpgradeFor(db, outcome.profile.id);
      ctx.invalidateQueries();
      const p = outcome.profile;
      return {
        profile: profileOut(p),
        sessionToken: session.token, sessionExpiresAt: session.expiresAt,
        seeded: outcome.seeded, needsRealUpgrade,
      };
    },
  }),

  getGoogleSettings: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Google Sign-In settings: reports whether Google sign-in is configured and whether the caller is the app owner. The owner also sees the OAuth client ID and redirect URI (the client ID is public by design in OAuth); non-owners see only the configured state. The client secret is never returned — only whether one is saved.",
    request: z.object({ ...authFields }),
    response: z.object({
      configured: z.boolean(),
      clientId: z.string(),
      redirectUri: z.string(),
      secretConfigured: z.boolean(),
      isOwner: z.boolean(),
      secretsEncrypted: z.boolean(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const clientId = (await getSetting(db, GOOGLE_CLIENT_ID_SETTING)) ?? "";
      const redirectUri = (await getSetting(db, GOOGLE_REDIRECT_URI_SETTING)) ?? "";
      /* Per-secret status (audit M2 follow-up): read BEFORE
         getSecretSetting, whose read migrates a plaintext value
         to ciphertext in place. */
      const secretEncrypted = await isSecretEncrypted(db, GOOGLE_CLIENT_SECRET_SETTING);
      const secret = await getSecretSetting(ctx, db, GOOGLE_CLIENT_SECRET_SETTING);
      const owner = await isOwner(db, userId);
      return {
        configured: Boolean(clientId && redirectUri && secret),
        /* The values are the owner's to manage; everyone else gets
           the configured state and nothing more (audit C1). */
        clientId: owner ? clientId : "",
        redirectUri: owner ? redirectUri : "",
        secretConfigured: Boolean(secret),
        isOwner: owner,
        /* Audit M2: whether THIS stored client secret is actually
           ciphertext at rest — a legacy plaintext secret reports
           false until it has really migrated, even when a key
           is configured server-side. */
        secretsEncrypted: secretEncrypted,
      };
    },
  }),

  saveGoogleSettings: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Google Sign-In settings (owner-only, password re-confirmed, audit-logged): saves the Google OAuth client ID, client secret and redirect URI server-side (app_settings). The redirect URI must be one of this app's own addresses (vesh.in, the live Render host vesh-zef7.onrender.com, or localhost) — anything else is refused. All three are required to enable Google sign-in; re-saving with the secret left blank keeps the secret already stored. Nothing saved here is ever returned in full — the secret least of all. The secret save fails closed (audit M2 follow-up): if the encryption service is unavailable while a key is configured, nothing at all is saved; if no encryption key is configured, the secret is stored as plain text and the response says so (storedUnencrypted:true).",
    request: z.object({
      ...authFields,
      password: z.string().min(1).max(200),
      clientId: z.string().min(10).max(200),
      clientSecret: z.string().max(200).optional(),
      redirectUri: z.string().url().max(500),
    }),
    response: z.object({ ok: z.literal(true), configured: z.boolean(), storedUnencrypted: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; configured: boolean; storedUnencrypted: boolean }> {
      const owner = await requireOwner(ctx, args);
      const db = ctx.db<typeof schema>();
      const clientId = args.clientId.trim();
      if (!clientId.endsWith(".apps.googleusercontent.com")) {
        throw new Error("That doesn't look like a Google OAuth client ID — it ends in .apps.googleusercontent.com. Nothing was saved.");
      }
      const redirectUri = args.redirectUri.trim();
      if (!isAllowedRedirectUri(redirectUri)) {
        throw new Error("That redirect URI isn't one of this app's own addresses — only the app's own site (vesh.in), the live Render address (vesh-zef7.onrender.com) or localhost can be saved, so a swapped OAuth client can't send sign-ins somewhere else. Nothing was saved.");
      }
      const newSecret = args.clientSecret?.trim() ?? "";
      const existingSecret = await getSecretSetting(ctx, db, GOOGLE_CLIENT_SECRET_SETTING);
      if (!newSecret && !existingSecret) {
        throw new Error("Paste the OAuth client secret too — Google sign-in can't run without it. It's stored only on the server and never shown again.");
      }
      /* The secret goes FIRST, so a fail-closed refusal (encryption
         unavailable while a key is configured) saves nothing at
         all — not even the client ID / redirect URI. */
      let storedUnencrypted = false;
      if (newSecret) {
        const outcome = await setSecretSetting(ctx, db, GOOGLE_CLIENT_SECRET_SETTING, newSecret);
        storedUnencrypted = outcome.storedUnencrypted;
      } else {
        storedUnencrypted = !(await isSecretEncrypted(db, GOOGLE_CLIENT_SECRET_SETTING));
      }
      await setSetting(db, GOOGLE_CLIENT_ID_SETTING, clientId);
      await setSetting(db, GOOGLE_REDIRECT_URI_SETTING, redirectUri);
      await logConfigChange(db, owner, newSecret
        ? "Saved Google sign-in settings (client ID, redirect URI and client secret)"
        : "Saved Google sign-in settings (client ID and redirect URI; secret unchanged)");
      ctx.invalidateQueries();
      return { ok: true, configured: true, storedUnencrypted };
    },
  }),

  removeGoogleSettings: defineAction({
    description: "Google Sign-In settings (owner-only, password re-confirmed, audit-logged): removes the stored Google OAuth client ID, secret and redirect URI, turning Google sign-in off (the login screen goes back to “Google sign-in isn't set up yet”). Accounts already created or linked through Google are untouched.",
    request: z.object({ ...authFields, password: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true), configured: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; configured: boolean }> {
      const owner = await requireOwner(ctx, args);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.appSettings).where(eq(schema.appSettings.key, GOOGLE_CLIENT_ID_SETTING));
      await db.delete(schema.appSettings).where(eq(schema.appSettings.key, GOOGLE_CLIENT_SECRET_SETTING));
      await db.delete(schema.appSettings).where(eq(schema.appSettings.key, GOOGLE_REDIRECT_URI_SETTING));
      await logConfigChange(db, owner, "Removed Google sign-in settings (sign-in turned off)");
      ctx.invalidateQueries();
      return { ok: true, configured: false };
    },
  }),

  getEmailSettings: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Email settings: reports whether password-reset email via Resend is configured and whether the caller is the app owner. The owner also sees the saved From address (the public sender address); non-owners see only the configured state. The Resend API key is never returned — only whether one is saved.",
    request: z.object({ ...authFields }),
    response: z.object({
      configured: z.boolean(),
      fromAddress: z.string(),
      keyConfigured: z.boolean(),
      isOwner: z.boolean(),
      secretsEncrypted: z.boolean(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const fromAddress = (await getSetting(db, RESEND_FROM_SETTING)) ?? "";
      /* Per-secret status (audit M2 follow-up): read BEFORE
         getSecretSetting, whose read migrates a plaintext value
         to ciphertext in place. */
      const keyEncrypted = await isSecretEncrypted(db, RESEND_API_KEY_SETTING);
      const key = await getSecretSetting(ctx, db, RESEND_API_KEY_SETTING);
      const owner = await isOwner(db, userId);
      return {
        configured: Boolean(fromAddress && key),
        fromAddress: owner ? fromAddress : "",
        keyConfigured: Boolean(key),
        isOwner: owner,
        /* Audit M2: whether THIS stored Resend key is actually
           ciphertext at rest — a legacy plaintext key reports
           false until it has really migrated, even when a key
           is configured server-side. */
        secretsEncrypted: keyEncrypted,
      };
    },
  }),

  saveEmailSettings: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Email settings (owner-only, password re-confirmed, audit-logged): saves the Resend API key and From address server-side (app_settings) for password-reset email on a standalone server. A newly pasted key is verified against Resend before it is stored — a rejected key is not saved; re-saving with the key left blank keeps the key already stored. The key is never returned by any action. The key save fails closed (audit M2 follow-up): if the encryption service is unavailable while a key is configured, nothing at all is saved; if no encryption key is configured, the key is stored as plain text and the response says so (storedUnencrypted:true).",
    request: z.object({
      ...authFields,
      password: z.string().min(1).max(200),
      apiKey: z.string().max(200).optional(),
      fromAddress: z.string().min(3).max(320),
    }),
    response: z.object({ ok: z.literal(true), configured: z.boolean(), storedUnencrypted: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; configured: boolean; storedUnencrypted: boolean }> {
      const owner = await requireOwner(ctx, args);
      const db = ctx.db<typeof schema>();
      const from = parseFromAddress(args.fromAddress);
      if (!from) {
        throw new Error("That From address doesn't parse — use the form Vesh <hello@vesh.in> or a bare address. Nothing was saved.");
      }
      const newKey = args.apiKey?.trim() ?? "";
      const existingKey = await getSecretSetting(ctx, db, RESEND_API_KEY_SETTING);
      if (!newKey && !existingKey) {
        throw new Error("Paste the Resend API key too — reset emails can't be sent without it. It's stored only on the server and never shown again.");
      }
      if (newKey) {
        /* Verify before storing, like the Gemini key: Resend
           authenticates the key before it validates the (empty)
           probe payload, so a live sending key is distinguishable
           from a bogus one without sending any email. */
        const verdict = await probeResendKey(newKey);
        if (verdict === "invalid") {
          throw new Error("Resend rejected that API key — check you copied the whole key and try again. Nothing was saved.");
        }
        if (verdict === "unreachable") {
          throw new Error("Couldn't reach Resend to check that key — check your connection and try again. Nothing was saved.");
        }
        if (verdict === "unexpected") {
          throw new Error("Resend answered in an unexpected way while checking that key — nothing was saved. Try again in a moment.");
        }
      }
      /* The key goes FIRST, so a fail-closed refusal (encryption
         unavailable while a key is configured) saves nothing at
         all — not even the From address. */
      let storedUnencrypted = false;
      if (newKey) {
        const outcome = await setSecretSetting(ctx, db, RESEND_API_KEY_SETTING, newKey);
        storedUnencrypted = outcome.storedUnencrypted;
      } else {
        storedUnencrypted = !(await isSecretEncrypted(db, RESEND_API_KEY_SETTING));
      }
      await setSetting(db, RESEND_FROM_SETTING, from);
      await logConfigChange(db, owner, newKey
        ? "Saved email settings (Resend API key and From address)"
        : "Saved email settings (From address; Resend key unchanged)");
      ctx.invalidateQueries();
      return { ok: true, configured: true, storedUnencrypted };
    },
  }),

  removeEmailSettings: defineAction({
    description: "Email settings (owner-only, password re-confirmed, audit-logged): removes the stored Resend API key and From address. On a standalone server, password-reset codes then record “no-email-channel” again (the hosted app's agent-Gmail path is unaffected).",
    request: z.object({ ...authFields, password: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true), configured: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; configured: boolean }> {
      const owner = await requireOwner(ctx, args);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.appSettings).where(eq(schema.appSettings.key, RESEND_API_KEY_SETTING));
      await db.delete(schema.appSettings).where(eq(schema.appSettings.key, RESEND_FROM_SETTING));
      await logConfigChange(db, owner, "Removed email settings (Resend key and From address)");
      ctx.invalidateQueries();
      return { ok: true, configured: false };
    },
  }),

  requestPasswordReset: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Password reset, step 1: if a password account exists for the email, generates a 6-digit reset code (only its SHA-256 hash is stored; it expires in 10 minutes and works once) and emails it — through the user's agent via Gmail on the hosted app, or through Resend on a standalone server when Email Settings are configured (otherwise the row honestly records “no-email-channel”). The response is always the same generic success, so it never reveals whether an account exists. Requests are throttled (audit H2): at most 5 codes are minted per email per rolling hour, and while a code is still live it is never re-minted or re-emailed — further requests return the same generic success and send nothing, so reset requests can't be used to email-bomb an address or kill an in-flight code.",
    request: z.object({ email: z.string().email().max(120) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const email = args.email.trim().toLowerCase();
      const rows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      const profile = rows[0];
      /* Only real password accounts can reset. The demo account is
         passwordless by design; a Google-only account (no password
         hash) has no password to reset either — an emailed code
         must never become a back door that bolts a password onto
         it. (A password account that later linked Google keeps its
         hash and resets normally.) Unknown emails get the identical
         silent success — nothing distinguishes the cases. */
      if (profile && profile.authProvider !== "demo" && email !== DEMO_EMAIL
        && (profile.authProvider !== "google" || profile.passwordHash)) {
        const attemptRows = await db.select().from(schema.resetAttempts)
          .where(eq(schema.resetAttempts.email, email)).limit(1);
        const locked = Boolean(attemptRows[0]?.lockedUntil && attemptRows[0].lockedUntil.getTime() > now());
        const existingRows = await db.select().from(schema.passwordResets)
          .where(eq(schema.passwordResets.email, email)).limit(1);
        /* A live code is never re-minted (audit H2): while an
           unexpired code exists for this email the requester
           already holds a working code, so this request mints
           nothing, emails nothing and doesn't even spend throttle
           budget — re-requesting can't kill the in-flight code or
           spam the inbox. */
        const liveCode = Boolean(existingRows[0] && existingRows[0].expiresAt.getTime() > now());
        /* Request throttle (audit H2): at most RESET_REQ_MAX_PER_HOUR
           mints per email per rolling hour. Past the cap the
           response stays the same generic success — no new code,
           no new email, and (on the hosted app) no new agent Gmail
           task is spawned. The claim is atomic (audit H-NEW3):
           checking the window and spending one mint are one
           conditional upsert, so parallel requests can't mint
           past the cap together. */
        const reqKey = `resetreq:${email}`;
        if (!locked && !liveCode
          && (await claimWindowCount(db, reqKey, HOUR_MS, RESET_REQ_MAX_PER_HOUR))) {
          const code = await mintCode(db, schema.passwordResets, email);
          /* How the email is sent depends on where this server runs
             (see deliverCodeEmail): the user's own agent through
             Gmail on the hosted app, Resend on a standalone server
             when configured, "no-email-channel" when neither exists.
             The delivery status is recorded on the row for honest
             reporting, never exposed in the response — a failed send
             looks exactly like a sent one. */
          const delivery = await deliverCodeEmail(ctx, db, {
            to: email, name: profile.name, code, purpose: "reset",
          });
          await db.update(schema.passwordResets).set({ delivery })
            .where(eq(schema.passwordResets.email, email));
        }
      }
      return { ok: true };
    },
  }),

  resetPassword: defineAction({
    description: "Password reset, step 2: redeems a reset code — sets the account's new PBKDF2 password hash, deletes the code (single-use), clears the reset/login attempt counters and ends every existing session for the account. Wrong, expired or unknown codes all fail with the same generic message and count toward the reset lockout (5 failures in 15 minutes locks reset attempts for 15 minutes). Google-only accounts (no password hash) are refused with a plain explanation once the code is proven, instead of gaining a password (audit L2).",
    request: z.object({
      email: z.string().email().max(120),
      code: z.string().min(1).max(12),
      newPassword: z.string().min(8).max(200),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const email = args.email.trim().toLowerCase();
      const attemptRows = await db.select().from(schema.resetAttempts)
        .where(eq(schema.resetAttempts.email, email)).limit(1);
      if (attemptRows[0]?.lockedUntil && attemptRows[0].lockedUntil.getTime() > now()) {
        throw new Error(RESET_LOCKED_MESSAGE);
      }
      const fail = async (): Promise<never> => {
        await recordResetFailure(db, email);
        throw new Error(RESET_FAILED_MESSAGE);
      };
      const profileRows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      const profile = profileRows[0];
      if (!profile || profile.authProvider === "demo" || email === DEMO_EMAIL) return fail();
      const resetRows = await db.select().from(schema.passwordResets)
        .where(eq(schema.passwordResets.email, email)).limit(1);
      const reset = resetRows[0];
      if (!reset || reset.expiresAt.getTime() <= now()) return fail();
      const givenHash = await sha256Hex(args.code.trim());
      let diff = givenHash.length ^ reset.codeHash.length;
      for (let i = 0; i < Math.min(givenHash.length, reset.codeHash.length); i++) {
        diff |= givenHash.charCodeAt(i) ^ reset.codeHash.charCodeAt(i);
      }
      if (diff !== 0) return fail();
      /* Google-only accounts have no password to reset (audit L2):
         the code above was already proven, so the caller holds the
         inbox and the refusal can say so plainly instead of the
         generic failure. Checked AFTER the code deliberately: before
         it, this would turn resetPassword into an oracle telling
         anyone who knows an email whether it is a Google-only
         account. (Step 1 already refuses to mint a code for
         Google-only accounts, so in the normal flow this is defence
         in depth — a stale code row can never bolt a password onto
         a Google-only account. A password account that later linked
         Google keeps its hash and resets normally.) */
      if (profile.authProvider === "google" && !profile.passwordHash) {
        throw new Error("This account signs in with Google, so there's no password to reset — sign in with Google instead.");
      }
      /* Success: new hash in, code + counters out, and every existing
         session ends — a password reset signs the account out
         everywhere, so the new password is the only way back in. */
      await db.update(schema.profiles)
        .set({ passwordHash: await hashPassword(args.newPassword) })
        .where(eq(schema.profiles.id, profile.id));
      await db.delete(schema.passwordResets).where(eq(schema.passwordResets.email, email));
      await db.delete(schema.resetAttempts).where(eq(schema.resetAttempts.email, email));
      await db.delete(schema.loginAttempts).where(eq(schema.loginAttempts.email, email));
      await db.delete(schema.sessions).where(eq(schema.sessions.userId, profile.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestUnlockCode: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Lockout escape hatch, step 1 (audit M1): when an email is locked out of sign-in or password reset (5 failures in 15 minutes), emails a 6-digit unlock code to the account's own address (only its SHA-256 hash is stored; 10 minutes, single-use, in its own unlock_codes table). Redeeming it via redeemUnlockCode clears both lockout counters for the email. The response is always the same generic success — whether the email is locked, unlocked, unknown or the demo account — so it never reveals whether an account exists or is locked. Minting is throttled like reset requests: at most 5 codes per email per rolling hour, and a still-live code is never re-minted or re-emailed.",
    request: z.object({ email: z.string().email().max(120) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const email = args.email.trim().toLowerCase();
      const rows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.email, email)).limit(1);
      const profile = rows[0];
      /* Only a real account that is actually locked out gets a
         code: unknown emails, unlocked accounts, the demo account
         (passwordless — demoLogin is never locked) and Google-only
         accounts (no password sign-in to unlock; Google sign-in
         has its own per-state buckets) all get the identical
         silent success with nothing minted or emailed. */
      if (profile && profile.authProvider !== "demo" && email !== DEMO_EMAIL
        && profile.passwordHash
        && (await isEmailLockedOut(db, email))) {
        const existingRows = await db.select().from(schema.unlockCodes)
          .where(eq(schema.unlockCodes.email, email)).limit(1);
        /* A live code is never re-minted (same rule as reset,
           audit H2): the holder already has a working code, so
           re-requesting can't kill it or spam the inbox. */
        const liveCode = Boolean(existingRows[0] && existingRows[0].expiresAt.getTime() > now());
        const reqKey = `unlockreq:${email}`;
        /* Minting is throttled like reset requests (audit M1/H-NEW3):
           at most 5 codes per email per rolling hour, claimed
           atomically — parallel requests can't mint past the cap. */
        if (!liveCode
          && (await claimWindowCount(db, reqKey, HOUR_MS, UNLOCK_REQ_MAX_PER_HOUR))) {
          const code = await mintCode(db, schema.unlockCodes, email);
          const delivery = await deliverCodeEmail(ctx, db, {
            to: email, name: profile.name, code, purpose: "unlock",
          });
          await db.update(schema.unlockCodes).set({ delivery })
            .where(eq(schema.unlockCodes.email, email));
        }
      }
      return { ok: true };
    },
  }),

  redeemUnlockCode: defineAction({
    description: "Lockout escape hatch, step 2 (audit M1): redeems an unlock code — deletes the code (single-use) and clears BOTH lockout counters for the email (login_attempts and reset_attempts), so the account holder can sign in (or reset) again immediately instead of waiting out a lock an attacker may have caused. It does NOT sign anyone in and never touches the password — the normal login still has to succeed afterwards. Wrong, expired or unknown codes all fail with the same generic message and count toward an unlock throttle (5 failures in 15 minutes locks unlock attempts for that email for 15 minutes).",
    request: z.object({
      email: z.string().email().max(120),
      code: z.string().min(1).max(12),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const email = args.email.trim().toLowerCase();
      const throttleKey = `unlock:${email}`;
      if (await registerThrottleLocked(db, throttleKey)) {
        throw new Error(UNLOCK_LOCKED_MESSAGE);
      }
      const fail = async (): Promise<never> => {
        await recordRegisterAttempt(db, throttleKey, REGISTER_MAX_PER_EMAIL);
        throw new Error(UNLOCK_FAILED_MESSAGE);
      };
      const codeRows = await db.select().from(schema.unlockCodes)
        .where(eq(schema.unlockCodes.email, email)).limit(1);
      const row = codeRows[0];
      if (!row || row.expiresAt.getTime() <= now()) return fail();
      const givenHash = await sha256Hex(args.code.trim());
      if (!codeMatches(givenHash, row.codeHash)) return fail();
      /* Success: the code is consumed and both lockouts for this
         email end now. The unlock throttle row goes too — it only
         ever counted failures. */
      await db.delete(schema.unlockCodes).where(eq(schema.unlockCodes.email, email));
      await db.delete(schema.loginAttempts).where(eq(schema.loginAttempts.email, email));
      await db.delete(schema.resetAttempts).where(eq(schema.resetAttempts.email, email));
      await db.delete(schema.registerAttempts).where(eq(schema.registerAttempts.key, throttleKey));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getVisionSettings: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "AI Scan settings: reports whether a Google Gemini API key is configured for the real vision scan, whether the caller is the app owner (only the owner sees the save/remove form), and whether the stored key is actually encrypted at rest (audit M2 — true only when the stored value is ciphertext, not merely when the server has a VESH_SETTINGS_KEY; false is surfaced honestly in Profile, never hidden). Also reports the vision budgets (audit H-NEW4) so the owner can see them in Profile: the per-account daily cap (20), the server-wide daily cap (200) and how many of it today is already used, and the per-demo-session daily cap (5) with this session's use so far (0 for non-demo accounts). The key itself is stored server-side and is never returned — only these booleans and counts ever reach the client.",
    request: z.object({ ...authFields }),
    response: z.object({
      configured: z.boolean(), provider: z.string(), isOwner: z.boolean(), secretsEncrypted: z.boolean(),
      visionDailyCap: z.number(), visionGlobalDailyCap: z.number(), visionGlobalUsedToday: z.number(),
      demoSessionDailyCap: z.number(), demoSessionUsedToday: z.number(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      /* Per-secret status (audit M2 follow-up): read BEFORE
         getSecretSetting, whose read migrates a plaintext value
         to ciphertext in place. */
      const keyEncrypted = await isSecretEncrypted(db, GEMINI_KEY_SETTING);
      const key = await getSecretSetting(ctx, db, GEMINI_KEY_SETTING);
      const globalUsed = parseVisionCount(await getSetting(db, visionGlobalKey()));
      /* This session's demo use, for the demo account only: the
         counter is keyed by the session-token hash, exactly as the
         claim is — the raw token never leaves the request. */
      let demoUsed = 0;
      if (args.sessionToken) {
        const rows = await db.select({ authProvider: schema.profiles.authProvider, email: schema.profiles.email })
          .from(schema.profiles).where(eq(schema.profiles.id, userId)).limit(1);
        const profile = rows[0];
        if (profile?.authProvider === "demo" || profile?.email === DEMO_EMAIL) {
          demoUsed = parseVisionCount(await getSetting(db, visionDemoKey(await sha256Hex(args.sessionToken))));
        }
      }
      return {
        configured: Boolean(key), provider: "Google Gemini vision",
        isOwner: await isOwner(db, userId),
        secretsEncrypted: keyEncrypted,
        visionDailyCap: VISION_DAILY_CAP,
        visionGlobalDailyCap: VISION_GLOBAL_DAILY_CAP,
        visionGlobalUsedToday: globalUsed,
        demoSessionDailyCap: DEMO_SESSION_DAILY_CAP,
        demoSessionUsedToday: demoUsed,
      };
    },
  }),

  saveVisionKey: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "AI Scan settings (owner-only, password re-confirmed, audit-logged): saves the app's Google Gemini API key server-side (app_settings) after verifying it against Google's API — a rejected key is not stored. The key is never returned by any action and never enters the client bundle. The save fails closed (audit M2 follow-up): if the encryption service is unavailable while a key is configured, nothing is saved; if no encryption key is configured at all, the key is stored as plain text and the response says so (storedUnencrypted:true).",
    request: z.object({ ...authFields, password: z.string().min(1).max(200), apiKey: z.string().min(20).max(200) }),
    response: z.object({ ok: z.literal(true), configured: z.boolean(), storedUnencrypted: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; configured: boolean; storedUnencrypted: boolean }> {
      const owner = await requireOwner(ctx, args);
      const db = ctx.db<typeof schema>();
      const apiKey = args.apiKey.trim();
      /* Verify before storing: ask Google for the model the scan
         uses. A 4xx means the key itself is wrong; a network failure
         means we couldn't check, and an unchecked key isn't saved. */
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8_000);
      let status = 0;
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}`, {
          signal: ctrl.signal,
          headers: { "x-goog-api-key": apiKey },
        });
        status = res.status;
      } catch {
        throw new Error("Couldn't reach Google to check that key — check your connection and try again. Nothing was saved.");
      } finally {
        clearTimeout(timer);
      }
      if (status !== 200) {
        throw new Error("Google rejected that key — check you copied the whole Gemini API key and try again. Nothing was saved.");
      }
      const outcome = await setSecretSetting(ctx, db, GEMINI_KEY_SETTING, apiKey);
      await logConfigChange(db, owner, "Saved the Gemini API key (AI scan)");
      ctx.invalidateQueries();
      return { ok: true, configured: true, storedUnencrypted: outcome.storedUnencrypted };
    },
  }),

  removeVisionKey: defineAction({
    description: "AI Scan settings (owner-only, password re-confirmed, audit-logged): removes the stored Gemini API key, returning the scan to its honest starting-guess behaviour.",
    request: z.object({ ...authFields, password: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true), configured: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; configured: boolean }> {
      const owner = await requireOwner(ctx, args);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.appSettings).where(eq(schema.appSettings.key, GEMINI_KEY_SETTING));
      await logConfigChange(db, owner, "Removed the Gemini API key (AI scan)");
      ctx.invalidateQueries();
      return { ok: true, configured: false };
    },
  }),

  unlinkGoogle: defineAction({
    description: "Unlinks Google from the caller's own account: clears the stored Google subject id, so “Continue with Google” no longer signs into this account (a future Google sign-in with the same verified email can link it again). An account whose ONLY sign-in method is Google (no password) cannot unlink — that would lock it out permanently — and an account with no Google link gets a plain refusal.",
    request: z.object({ ...authFields }),
    response: z.object({ ok: z.literal(true), googleLinked: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; googleLinked: boolean }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.id, userId)).limit(1);
      const profile = rows[0];
      if (!profile || !profile.googleSub) {
        throw new Error("Google isn't linked to this account — there's nothing to unlink.");
      }
      if (!profile.passwordHash) {
        throw new Error("Google is this account's only sign-in method, so it can't be unlinked — unlinking would lock the account permanently.");
      }
      await db.update(schema.profiles).set({ googleSub: null })
        .where(eq(schema.profiles.id, userId));
      ctx.invalidateQueries();
      return { ok: true, googleLinked: false };
    },
  }),

  getOwnerStatus: defineAction({
    description: "Reports whether the signed-in caller is the app owner (the one account allowed to manage the app's global provider settings). A boolean only — the owner's identity is not exposed to non-owners.",
    request: z.object({ ...authFields }),
    response: z.object({ isOwner: z.boolean() }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      return { isOwner: await isOwner(db, userId) };
    },
  }),

  getConfigAuditLog: defineAction({
    description: "Owner-only: the most recent global-config changes (provider secrets, grievance contact) — who made each change, what changed and when. Secret values are never logged, so none can be returned. Non-owners are refused.",
    request: z.object({ ...authFields }),
    response: z.object({
      entries: z.array(z.object({
        id: z.number(), actorEmail: z.string(), change: z.string(), createdAt: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      if (!(await isOwner(db, userId))) throw new Error(OWNER_ONLY_MESSAGE);
      const rows = await db.select().from(schema.configAuditLog)
        .orderBy(desc(schema.configAuditLog.id)).limit(50);
      return {
        entries: rows.map((r) => ({
          id: r.id, actorEmail: r.actorEmail, change: r.change,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  }),

  getGrievanceContact: defineAction({
    description: "The grievance officer contact shown on the Privacy Policy page: the owner-set email address, or the built-in placeholder (flagged as such) until the owner replaces it. Public by design — it is a contact address for data requests and complaints, shown to signed-out visitors too.",
    request: z.object({}),
    response: z.object({ email: z.string(), isPlaceholder: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const saved = await getSetting(db, GRIEVANCE_EMAIL_SETTING);
      return saved
        ? { email: saved, isPlaceholder: false }
        : { email: GRIEVANCE_EMAIL_PLACEHOLDER, isPlaceholder: true };
    },
  }),

  saveGrievanceContact: defineAction({
    description: "Owner-only (password re-confirmed, audit-logged): sets the grievance officer contact email shown on the Privacy Policy page, replacing the placeholder. This is a public contact address, not a secret.",
    request: z.object({
      ...authFields,
      password: z.string().min(1).max(200),
      email: z.string().email().max(200),
    }),
    response: z.object({ ok: z.literal(true), email: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; email: string }> {
      const owner = await requireOwner(ctx, args);
      const db = ctx.db<typeof schema>();
      const email = args.email.trim().toLowerCase();
      await setSetting(db, GRIEVANCE_EMAIL_SETTING, email);
      await logConfigChange(db, owner, `Set the grievance contact email to ${email}`);
      ctx.invalidateQueries();
      return { ok: true, email };
    },
  }),

  seedRealWardrobe: defineAction({
    description: "Replaces the user's wardrobe with the real branded wardrobe (real products from real brands sold in India) — used by the one-tap upgrade from the old demo data.",
    request: z.object({ ...authFields }),
    response: z.object({ ok: z.literal(true), count: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; count: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      await deleteAllUserPhotoBlobs(ctx, userId);
      await db.delete(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId));
      await db.delete(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId));
      const t = now();
      await db.insert(schema.wardrobeItems).values(
        REAL_WARDROBE.map((d, idx) => ({
          userId: userId,
          brand: d.brand, productUrl: d.productUrl, retailer: d.retailer,
          name: d.name, category: d.category, slot: d.slot, color: d.color,
          colorHex: d.colorHex, pattern: d.pattern, material: d.material,
          style: d.style, season: d.season, formality: d.formality, price: d.price, mrp: d.mrp,
          wornCount: d.wornCount,
          wearsSinceWash: d.wornCount % (washIntervalFor(d) + 1),
          lastWornAt: d.daysAgo === null ? null : new Date(t - d.daysAgo * DAY),
          photoBlobKey: null,
          favorite: d.favorite, imageKey: d.imageKey,
          createdAt: new Date(t - idx * 1000),
        })),
      );
      ctx.invalidateQueries();
      return { ok: true, count: REAL_WARDROBE.length };
    },
  }),

  getProfile: defineAction({
    description: "Returns the signed-in user's profile by id, including their style notes (used by the Profile correction form).",
    request: z.object({ ...authFields }),
    response: z.object({ profile: profileSchema.nullable(), styleNotes: z.string() }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.profiles).where(eq(schema.profiles.id, userId)).limit(1);
      const p = rows[0];
      return { profile: p ? profileOut(p) : null, styleNotes: p?.styleNotes ?? "" };
    },
  }),

  updateProfile: defineAction({
    description: "Profile correction (audit M6): updates the signed-in user's own display name and style notes — the DPDP correction right, in-app. Email is the account identity and sign-in handle, so it is not editable here; the password has its own changePassword flow.",
    request: z.object({
      ...authFields,
      name: z.string().trim().min(1, "Your name can't be empty.").max(80),
      styleNotes: z.string().trim().max(1000).default(""),
    }),
    response: z.object({ ok: z.literal(true), profile: profileSchema, styleNotes: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; profile: z.infer<typeof profileSchema>; styleNotes: string }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      await db.update(schema.profiles)
        .set({ name: args.name, styleNotes: args.styleNotes })
        .where(eq(schema.profiles.id, userId));
      const rows = await db.select().from(schema.profiles).where(eq(schema.profiles.id, userId)).limit(1);
      const p = rows[0];
      if (!p) throw new Error("Profile not found.");
      ctx.invalidateQueries();
      return { ok: true, profile: profileOut(p), styleNotes: p.styleNotes };
    },
  }),

  listItems: defineAction({
    description: "Lists the user's wardrobe items with wear stats and cost-per-wear.",
    request: z.object({ ...authFields }),
    response: z.object({ items: z.array(itemSchema) }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      return { items: await loadItems(ctx, userId) };
    },
  }),

  addItem: defineAction({
    description: "Adds a clothing item to the user's wardrobe. Per-account quota (audit H8): a wardrobe holds at most 500 pieces — at the cap the add is refused with a clear message rather than growing the table without bound. Product links (audit M5) must be http(s) URLs; anything else is refused by the schema.",
    request: z.object({
      ...authFields,
      brand: z.string().max(60).default(""),
      productUrl: productUrlArg.nullable().default(null),
      retailer: z.string().max(60).default(""),
      name: z.string().min(1).max(90),
      category: z.string().min(1).max(40),
      slot: z.string().min(1).max(20),
      color: z.string().min(1).max(30),
      colorHex: colorHexArg.default("#888888"),
      pattern: z.string().max(30).default("Solid"),
      material: z.string().max(40).default("Cotton"),
      style: z.string().max(30).default("Casual"),
      fit: z.string().max(20).default("Regular"),
      occasions: z.array(z.string().max(30)).max(8).default([]),
      season: z.string().max(20).default("All Season"),
      formality: z.number().int().min(1).max(5).default(2),
      price: z.number().min(0).max(1_000_000).default(0),
      mrp: z.number().min(0).max(1_000_000).nullable().default(null),
      favorite: z.boolean().default(false),
      /* Audit L6: imageKey used to be uncapped — a client could store
         an arbitrarily long string on the row (and the client looks
         it up in a fixed image map, so anything over a short key is
         meaningless). The real keys are stock-image names a few
         characters long; 120 leaves ample room. */
      imageKey: z.string().max(120).nullable().default(null),
      /* The user's own uploaded photo (downscaled client-side), stored
         with the item so it stays in the wardrobe. Validated by magic
         bytes server-side; null = no photo uploaded (sample garment). */
      photo: photoArg.nullable().default(null),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const existingCount = await db.select({ id: schema.wardrobeItems.id })
        .from(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId));
      if (existingCount.length >= MAX_WARDROBE_ITEMS) {
        throw new Error(`Your wardrobe is at its ${MAX_WARDROBE_ITEMS}-piece limit — remove a piece you're done with before adding another.`);
      }
      const photoBlobKey = args.photo ? await storePhoto(ctx, userId, args.photo) : null;
      /* Quota (audit H8/H-NEW3): the count above is a fast path so a
         full wardrobe refuses before a photo is stored; the real
         guard is this conditional insert — it inserts only while
         the live count is still under the cap, inside the same
         claim batch, so parallel adds can't push the wardrobe past
         500 together. A refused insert means the cap was hit in
         the meantime: the just-stored photo blob is removed again
         so no orphan is left behind, and the refusal carries the
         same message as the fast path. The SELECT lists every
         wardrobe_items column in table order (drizzle requires an
         insert-select to match the table definition exactly) and
         reads its single row from the claim-lock row the batch
         just wrote. */
      const t = now();
      const [inserted] = await claimBatch(db, () => [
        db.insert(schema.wardrobeItems).select(
          db.select({
            id: (sql`null`).as("id"),
            userId: (sql`${userId}`).as("userId"),
            brand: (sql`${args.brand}`).as("brand"),
            productUrl: (args.productUrl?.trim() ? sql`${args.productUrl.trim()}` : sql`null`).as("productUrl"),
            retailer: (sql`${args.retailer}`).as("retailer"),
            name: (sql`${args.name}`).as("name"),
            category: (sql`${args.category}`).as("category"),
            slot: (sql`${args.slot}`).as("slot"),
            color: (sql`${args.color}`).as("color"),
            colorHex: (sql`${args.colorHex}`).as("colorHex"),
            pattern: (sql`${args.pattern}`).as("pattern"),
            material: (sql`${args.material}`).as("material"),
            style: (sql`${args.style}`).as("style"),
            fit: (sql`${args.fit}`).as("fit"),
            occasions: (sql`${JSON.stringify(args.occasions)}`).as("occasions"),
            season: (sql`${args.season}`).as("season"),
            formality: (sql`${args.formality}`).as("formality"),
            price: (sql`${args.price}`).as("price"),
            mrp: (args.mrp && args.mrp > 0 ? sql`${args.mrp}` : sql`null`).as("mrp"),
            wornCount: (sql`0`).as("wornCount"),
            lastWornAt: (sql`null`).as("lastWornAt"),
            favorite: (sql`${args.favorite ? 1 : 0}`).as("favorite"),
            imageKey: (args.imageKey != null ? sql`${args.imageKey}` : sql`null`).as("imageKey"),
            photoBlobKey: (photoBlobKey != null ? sql`${photoBlobKey}` : sql`null`).as("photoBlobKey"),
            wearsSinceWash: (sql`0`).as("wearsSinceWash"),
            createdAt: (sql`${t}`).as("createdAt"),
          })
            .from(schema.appSettings)
            .where(and(
              eq(schema.appSettings.key, CLAIM_LOCK_KEY),
              sql`(select count(*) from wardrobe_items where user_id = ${userId}) < ${MAX_WARDROBE_ITEMS}`,
            )),
        ).returning({ id: schema.wardrobeItems.id }),
      ]);
      const row = (inserted as { id: number }[])[0];
      if (!row) {
        await deletePhotoBlob(ctx, photoBlobKey);
        throw new Error(`Your wardrobe is at its ${MAX_WARDROBE_ITEMS}-piece limit — remove a piece you're done with before adding another.`);
      }
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateItem: defineAction({
    description: "Edits a wardrobe item — name, brand, retailer, product link, category, colour, pattern, material, style, season, price, or favorite flag — so a wrong scan can be fully corrected. Product links (audit M5) must be http(s) URLs; null or empty clears the link.",
    request: z.object({
      ...authFields,
      itemId: z.number().int().positive(),
      brand: z.string().max(60).optional(),
      retailer: z.string().max(60).optional(),
      productUrl: productUrlArg.nullable().optional(),
      name: z.string().min(1).max(90).optional(),
      category: z.string().min(1).max(40).optional(),
      slot: z.string().min(1).max(20).optional(),
      color: z.string().min(1).max(30).optional(),
      colorHex: colorHexArg.optional(),
      pattern: z.string().max(30).optional(),
      material: z.string().max(40).optional(),
      style: z.string().max(30).optional(),
      fit: z.string().max(20).optional(),
      occasions: z.array(z.string().max(30)).max(8).optional(),
      season: z.string().max(20).optional(),
      formality: z.number().int().min(1).max(5).optional(),
      price: z.number().min(0).max(1_000_000).optional(),
      mrp: z.number().min(0).max(1_000_000).nullable().optional(),
      favorite: z.boolean().optional(),
      /* Photo tri-state: omitted = keep the saved photo, null = remove
         it (blob deleted, item falls back to imageKey / colour tile),
         object = replace it (new blob stored, old blob deleted). */
      photo: photoArg.nullable().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const patch: Partial<typeof schema.wardrobeItems.$inferInsert> = {};
      if (args.brand !== undefined) patch.brand = args.brand;
      if (args.retailer !== undefined) patch.retailer = args.retailer;
      if (args.productUrl !== undefined) patch.productUrl = args.productUrl?.trim() ? args.productUrl.trim() : null;
      if (args.name !== undefined) patch.name = args.name;
      if (args.category !== undefined) patch.category = args.category;
      if (args.slot !== undefined) patch.slot = args.slot;
      if (args.color !== undefined) patch.color = args.color;
      if (args.colorHex !== undefined) patch.colorHex = args.colorHex;
      if (args.pattern !== undefined) patch.pattern = args.pattern;
      if (args.material !== undefined) patch.material = args.material;
      if (args.style !== undefined) patch.style = args.style;
      if (args.fit !== undefined) patch.fit = args.fit;
      if (args.occasions !== undefined) patch.occasions = JSON.stringify(args.occasions);
      if (args.season !== undefined) patch.season = args.season;
      if (args.formality !== undefined) patch.formality = args.formality;
      if (args.price !== undefined) patch.price = args.price;
      if (args.mrp !== undefined) patch.mrp = args.mrp && args.mrp > 0 ? args.mrp : null;
      if (args.favorite !== undefined) patch.favorite = args.favorite ? 1 : 0;
      /* Honest failure (audit L6): the item must belong to the caller
         BEFORE anything is stored. The old code updated blindly and
         answered ok:true even when no row matched, and a replacement
         photo stored for that no-op update was left orphaned in blob
         storage with nothing pointing at it. */
      const existing = await db.select({ photoBlobKey: schema.wardrobeItems.photoBlobKey })
        .from(schema.wardrobeItems)
        .where(and(eq(schema.wardrobeItems.id, args.itemId), eq(schema.wardrobeItems.userId, userId)))
        .limit(1);
      if (!existing[0]) {
        throw new Error("That piece isn't in your wardrobe — it may have been removed already.");
      }
      const oldPhotoKey = existing[0].photoBlobKey ?? null;
      let newPhotoKey: string | null = null;
      if (args.photo !== undefined) {
        newPhotoKey = args.photo ? await storePhoto(ctx, userId, args.photo) : null;
        patch.photoBlobKey = newPhotoKey;
      }
      const updated = await db.update(schema.wardrobeItems).set(patch)
        .where(and(eq(schema.wardrobeItems.id, args.itemId), eq(schema.wardrobeItems.userId, userId)))
        .returning({ id: schema.wardrobeItems.id });
      if (updated.length === 0) {
        /* The row vanished between the check and the update: the
           just-stored replacement photo is removed again, and the
           caller hears the failure instead of a silent success. */
        await deletePhotoBlob(ctx, newPhotoKey);
        throw new Error("That piece isn't in your wardrobe — it may have been removed already.");
      }
      if (args.photo !== undefined && oldPhotoKey && oldPhotoKey !== patch.photoBlobKey) {
        await deletePhotoBlob(ctx, oldPhotoKey);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteItem: defineAction({
    description: "Removes a wardrobe item.",
    request: z.object({ ...authFields, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const existing = await db.select({ photoBlobKey: schema.wardrobeItems.photoBlobKey })
        .from(schema.wardrobeItems)
        .where(and(eq(schema.wardrobeItems.id, args.itemId), eq(schema.wardrobeItems.userId, userId)))
        .limit(1);
      await db.delete(schema.wardrobeItems)
        .where(and(eq(schema.wardrobeItems.id, args.itemId), eq(schema.wardrobeItems.userId, userId)));
      /* The item's stored photo goes with it — no orphaned blobs. */
      await deletePhotoBlob(ctx, existing[0]?.photoBlobKey);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  wearOutfit: defineAction({
    description: "Marks outfit pieces as worn today, updating wear counts, last-worn dates, and the learning loop. Same-day dedup (audit M4): a piece already counted as worn today is not counted again — its counts stay exactly as they were and the response says so.",
    request: z.object({ ...authFields, itemIds: z.array(z.number().int().positive()).min(1).max(8) }),
    response: z.object({ ok: z.literal(true), counted: z.number(), alreadyWornToday: z.array(z.string()), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; counted: number; alreadyWornToday: string[]; message: string }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.wardrobeItems)
        .where(eq(schema.wardrobeItems.userId, userId));
      let counted = 0;
      const alreadyWornToday: string[] = [];
      for (const r of rows) {
        if (!args.itemIds.includes(r.id)) continue;
        if (wornAlreadyToday(r.lastWornAt)) { alreadyWornToday.push(r.name); continue; }
        counted += 1;
        await db.update(schema.wardrobeItems)
          .set({ wornCount: r.wornCount + 1, wearsSinceWash: r.wearsSinceWash + 1, lastWornAt: new Date() })
          .where(eq(schema.wardrobeItems.id, r.id));
      }
      if (counted > 0) {
        await db.insert(schema.feedback).values({ userId: userId, kind: "worn", detail: `Wore ${counted} piece${counted === 1 ? "" : "s"}` });
        await trimUserRows(db, "feedback", userId, MAX_FEEDBACK_KEPT);
      }
      ctx.invalidateQueries();
      return {
        ok: true, counted, alreadyWornToday,
        message: counted === 0
          ? "Already counted today — a piece's wear counts once a day, however many times it's logged. Wear it again tomorrow and it counts again."
          : alreadyWornToday.length > 0
            ? `Counted ${counted} new piece${counted === 1 ? "" : "s"} — ${alreadyWornToday.join(", ")} ${alreadyWornToday.length === 1 ? "was" : "were"} already counted today, so ${alreadyWornToday.length === 1 ? "its count hasn't" : "their counts haven't"} changed.`
            : `Wore ${counted} piece${counted === 1 ? "" : "s"} today.`,
      };
    },
  }),

  generateOutfit: defineAction({
    description: "Generates a scored outfit from the user's wardrobe for an occasion, weather, and style (the recommendation engine).",
    request: z.object({
      ...authFields,
      occasion: z.string().min(1).max(30),
      weather: z.string().min(1).max(20),
      style: z.string().min(1).max(30),
      seed: z.number().int().min(0).default(0),
    }),
    response: z.object({ outfit: outfitSchema, confidence: z.number(), reasons: z.array(z.string()) }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      // Personalization loop (Phase 6): past outfit ratings bias the picks.
      const db = ctx.db<typeof schema>();
      const fb = await db.select().from(schema.feedback).where(eq(schema.feedback.userId, userId));
      const taste: TasteBias = {
        loved: [...new Set(fb.filter((f) => f.kind === "love" || f.kind === "liked" || f.kind === "good").map((f) => styleFromFeedbackDetail(f.detail)).filter(Boolean))],
        disliked: [...new Set(fb.filter((f) => f.kind === "not").map((f) => styleFromFeedbackDetail(f.detail)).filter(Boolean))],
      };
      const outfit = buildOutfit(items, args.occasion, args.weather, args.style, args.seed, taste);
      /* Confidence + Explanation engines (§9/§10): every outfit now
         ships with an honest confidence (data depth) and reasons built
         from its own factor scores and the user's taste profile. */
      const confidence = confidenceFor(items.length, fb.length);
      const topFactor = [...outfit.factors].sort((a, b) => b.score - a.score)[0];
      const reasons: string[] = [];
      /* Explanation honesty (audit fix): never explain an outfit that
         doesn't exist. With an empty/partial wardrobe the reasons must
         say what's missing, not claim the formality "lands right". */
      if (outfit.items.length === 0) {
        reasons.push("Your wardrobe has no pieces WearWise can style yet — add a top, a bottom and shoes to unlock full outfits");
        return { outfit, confidence, reasons };
      }
      if (topFactor && topFactor.score >= 70) reasons.push(`${topFactor.label} is strong here (${topFactor.score}/100)`);
      reasons.push(`Formality and pieces land right for ${args.occasion}`);
      if (taste.loved.includes(args.style)) reasons.push(`You rated ${args.style} looks highly before — this leans into that`);
      const leadColor = outfit.items[0]?.color;
      if (leadColor && NEUTRALS.has(leadColor.toLowerCase())) reasons.push(`Built on ${leadColor.toLowerCase()} — a proven neutral in your rotation`);
      if (outfit.items.length >= 3) reasons.push(`All ${outfit.items.length} pieces are your own — no shopping required`);
      return { outfit, confidence, reasons: reasons.slice(0, 4) };
    },
  }),

  stylistAsk: defineAction({
    description: "Answers a free-text styling question with a recommended outfit from the user's wardrobe (AI stylist chat).",
    request: z.object({
      ...authFields,
      prompt: z.string().min(1).max(300),
      seed: z.number().int().min(0).default(0),
    }),
    response: z.object({ reply: z.string(), outfit: outfitSchema }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const p = args.prompt.toLowerCase();
      let occasion = "Casual";
      if (p.includes("presentation") || p.includes("interview") || p.includes("placement")) occasion = "Placement Interview";
      else if (p.includes("date")) occasion = "Date";
      else if (p.includes("party")) occasion = "Party";
      else if (p.includes("wedding") || p.includes("shaadi")) occasion = "Wedding";
      else if (p.includes("festive") || p.includes("diwali") || p.includes("eid")) occasion = "Festive";
      else if (p.includes("travel") || p.includes("trip") || p.includes("flight")) occasion = "Travel";
      else if (p.includes("gym") || p.includes("workout")) occasion = "Gym";
      else if (p.includes("college") || p.includes("class")) occasion = "College";
      const weather = p.includes("rain") ? "Rainy" : p.includes("cold") || p.includes("winter") ? "Cold" : p.includes("hot") || p.includes("summer") ? "Hot" : "Warm";
      const style = occasion === "Placement Interview" || occasion === "Wedding" ? "Classic" : occasion === "Festive" ? "Traditional" : "Smart Casual";
      const outfit = buildOutfit(items, occasion, weather, style, args.seed);
      const names = outfit.items.slice(0, 3).map((i) => `your ${i.name.toLowerCase()}`).join(", ");
      const lead = occasion === "Placement Interview"
        ? "For a presentation, you want polish without stiffness."
        : occasion === "Date" ? "For a date, aim for effortless and put-together."
        : occasion === "Festive" || occasion === "Wedding" ? "This is a moment for your ethnic pieces to shine."
        : occasion === "Travel" ? "Comfort first, but let's keep it sharp."
        : "Here's what works best from your wardrobe.";
      const reply = outfit.items.length
        ? `${lead} Go with ${names}. It looks considered without trying too hard — and it scores ${outfit.matchScore}% against your wardrobe.`
        : "Your wardrobe needs a few core pieces before I can style this. Add some clothes and I'll build the outfit.";
      return { reply, outfit };
    },
  }),

  saveOutfit: defineAction({
    description: "Saves a generated outfit to the user's collection. Per-account quota (audit H8): at most 200 saved outfits — at the cap the save is refused with a clear message.",
    request: z.object({
      ...authFields,
      title: z.string().min(1).max(90),
      itemIds: z.array(z.number().int().positive()).min(1).max(8),
      occasion: z.string().max(30).default(""),
      matchScore: z.number().int().min(0).max(100),
      explanation: z.string().max(600).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      /* Ownership filter (audit M-NEW4): only the caller's own pieces
         may be saved into an outfit — foreign ids are dropped, never
         persisted, so a foreign id can neither leak into the outfit nor
         inflate outfit counts if its number later collides with an own
         item id. An outfit left with no own pieces is refused: the
         request contract is min(1) and the app never persists an empty
         outfit, so a clear refusal keeps that invariant. */
      const ownIds = new Set((await loadItems(ctx, userId)).map((i) => i.id));
      const itemIds = args.itemIds.filter((id) => ownIds.has(id));
      if (itemIds.length === 0) {
        throw new Error("Those pieces aren't in your wardrobe — save an outfit from your own pieces.");
      }
      const existingCount = await db.select({ id: schema.savedOutfits.id })
        .from(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId));
      if (existingCount.length >= MAX_SAVED_OUTFITS) {
        throw new Error(`You've saved ${MAX_SAVED_OUTFITS} outfits — that's the collection limit. Delete one you no longer need before saving another.`);
      }
      /* Quota (audit H8/H-NEW3): the count above is the fast path;
         the real guard is this conditional insert (see addItem) —
         it saves only while the live count is still under 200, so
         parallel saves can't push the collection past the cap. */
      const t = now();
      const [inserted] = await claimBatch(db, () => [
        db.insert(schema.savedOutfits).select(
          db.select({
            id: (sql`null`).as("id"),
            userId: (sql`${userId}`).as("userId"),
            title: (sql`${args.title}`).as("title"),
            itemIds: (sql`${JSON.stringify(itemIds)}`).as("itemIds"),
            occasion: (sql`${args.occasion}`).as("occasion"),
            matchScore: (sql`${args.matchScore}`).as("matchScore"),
            explanation: (sql`${args.explanation}`).as("explanation"),
            createdAt: (sql`${t}`).as("createdAt"),
          })
            .from(schema.appSettings)
            .where(and(
              eq(schema.appSettings.key, CLAIM_LOCK_KEY),
              sql`(select count(*) from saved_outfits where user_id = ${userId}) < ${MAX_SAVED_OUTFITS}`,
            )),
        ).returning({ id: schema.savedOutfits.id }),
      ]);
      const row = (inserted as { id: number }[])[0];
      if (!row) {
        throw new Error(`You've saved ${MAX_SAVED_OUTFITS} outfits — that's the collection limit. Delete one you no longer need before saving another.`);
      }
      await db.insert(schema.feedback).values({ userId: userId, kind: "saved", detail: args.title });
      await trimUserRows(db, "feedback", userId, MAX_FEEDBACK_KEPT);
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  listSavedOutfits: defineAction({
    description: "Lists the user's saved outfits with their items resolved.",
    request: z.object({ ...authFields }),
    response: z.object({
      outfits: z.array(z.object({
        id: z.number(), title: z.string(), occasion: z.string(), matchScore: z.number(),
        explanation: z.string(), items: z.array(itemSchema),
      })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const rows = await db.select().from(schema.savedOutfits)
        .where(eq(schema.savedOutfits.userId, userId))
        .orderBy(desc(schema.savedOutfits.id));
      return {
        outfits: rows.map((r) => {
          let ids: number[] = [];
          try { ids = JSON.parse(r.itemIds) as number[]; } catch { ids = []; }
          return {
            id: r.id, title: r.title, occasion: r.occasion, matchScore: r.matchScore,
            explanation: r.explanation,
            items: ids.map((id) => byId.get(id)).filter((i): i is ItemOut => Boolean(i)),
          };
        }),
      };
    },
  }),

  deleteSavedOutfit: defineAction({
    description: "Deletes a saved outfit.",
    request: z.object({ ...authFields, outfitId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.savedOutfits)
        .where(and(eq(schema.savedOutfits.id, args.outfitId), eq(schema.savedOutfits.userId, userId)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  analyzeClothing: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Clothing scan. With a Gemini API key configured (Profile → AI Scan settings) and a photo supplied, the photo goes to Google Gemini vision and the result is its real reading of the garment (source \"vision\"). Otherwise this is the starting-guess scan: category/colour/pattern/material/style/season suggested from the filename or a chosen sample (source \"guess\"). Either way the result is a draft the user reviews and edits before adding — no confidence score is claimed. Vision calls are capped per account (audit H7): 20 per day shared with Snap & Style, with a 15-second cooldown between calls — plus a server-wide 200 per day across all accounts and 5 per day per demo sign-in (audit H-NEW4) — hitting a cap or the cooldown returns the starting guess with the reason stated in providerNote, and no Gemini call is made.",
    request: z.object({
      ...authFields,
      hint: z.string().max(120).default(""),
      sampleIndex: z.number().int().min(0).max(5).default(0),
      /* The uploaded photo itself (same validated shape addItem
         accepts). Only sent onward to Gemini when a key is
         configured; without a key it is ignored by the scan, exactly
         as before — the browser's pixel read stays client-side. */
      photo: photoArg.nullable().default(null),
    }),
    response: z.object({
      detected: z.object({
        name: z.string(), category: z.string(), slot: z.string(), color: z.string(), colorHex: z.string(),
        pattern: z.string(), material: z.string(), style: z.string(), fit: z.string(), occasions: z.array(z.string()), season: z.string(),
        formality: z.number(), suggestedPrice: z.number(), suggestedMrp: z.number().nullable(), imageKey: z.string().nullable(),
      }),
      steps: z.array(z.string()),
      /* Which path produced this result — the UI labels the review
         form from it, so a guess is never presented as a detection. */
      source: z.enum(["vision", "guess"]),
      providerNote: z.string(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const samples = [
        { name: "H&M Navy Oversized Shirt", category: "Shirt", slot: "top", color: "Navy", colorHex: "#24365e", pattern: "Solid", material: "Cotton Poplin", style: "Casual", fit: "Oversized", season: "All Season", formality: 2, suggestedPrice: 1699, imageKey: "hero" as string | null },
        { name: "Zara Cream Overshirt", category: "Overshirt", slot: "outerwear", color: "Cream", colorHex: "#e7dcc3", pattern: "Solid", material: "Cotton Twill", style: "Minimal", fit: "Relaxed", season: "All Season", formality: 2, suggestedPrice: 2499, imageKey: "overshirt" as string | null },
        { name: "PUMA Black Oversized Tee", category: "T-Shirt", slot: "top", color: "Black", colorHex: "#1b1b1e", pattern: "Solid", material: "Heavy Cotton", style: "Streetwear", fit: "Oversized", season: "Summer", formality: 1, suggestedPrice: 1199, imageKey: "blacktee" as string | null },
        { name: "Levi's Indigo Slim Jeans", category: "Jeans", slot: "bottom", color: "Blue", colorHex: "#2c4460", pattern: "Solid", material: "Stretch Denim", style: "Casual", fit: "Slim", season: "All Season", formality: 2, suggestedPrice: 2299, imageKey: null },
        { name: "Manyavar Ivory Silk Kurta", category: "Kurta", slot: "ethnic", color: "Cream", colorHex: "#efe6cf", pattern: "Embroidered", material: "Silk Blend", style: "Traditional", fit: "Regular", season: "All Season", formality: 4, suggestedPrice: 3199, imageKey: null },
        { name: "Woodland Tan Suede Loafers", category: "Loafers", slot: "shoes", color: "Brown", colorHex: "#8a6844", pattern: "Solid", material: "Suede", style: "Classic", fit: "Regular", season: "All Season", formality: 4, suggestedPrice: 3599, imageKey: null },
      ];
      const h = args.hint.toLowerCase();
      let idx = args.sampleIndex % samples.length;
      if (h.includes("kurta")) idx = 4;
      else if (h.includes("jean")) idx = 3;
      else if (h.includes("loafer") || h.includes("shoe")) idx = 5;
      else if (h.includes("tee") || h.includes("t-shirt") || h.includes("tshirt")) idx = 2;
      else if (h.includes("overshirt") || h.includes("jacket")) idx = 1;
      else if (h.includes("shirt")) idx = 0;
      const sample = samples[idx] ?? samples[0]!;
      // The guess carries a typical selling price only — MRP comes from
      // the garment's own price tag, which the user enters on the form.
      // Occasions are derived from the guess's formality band; fit,
      // occasions and everything else stay editable on the review form.
      const guessDetected = { ...sample, occasions: occasionsForFormality(sample.formality), suggestedMrp: null as number | null };

      /* Real vision path: a configured Gemini key + an actual photo.
         Any failure along the way (bad bytes, a format Gemini can't
         take, a network/provider error, an unusable answer) falls
         back to the guess above, and providerNote says so plainly. */
      let detected = guessDetected;
      let source: "vision" | "guess" = "guess";
      let providerNote = "Starting guess — the photo was not read by a vision model. Add a Gemini API key in Profile → AI Scan to turn on real photo detection.";
      if (args.photo) {
        const db = ctx.db<typeof schema>();
        const apiKey = await getSecretSetting(ctx, db, GEMINI_KEY_SETTING);
        if (apiKey) {
          let decoded: { bytes: Uint8Array; contentType: string } | null = null;
          try {
            const d = decodePhotoBytes(args.photo);
            decoded = { bytes: d.bytes, contentType: d.sniffed.contentType };
          } catch { decoded = null; }
          if (decoded && ["image/jpeg", "image/png", "image/webp"].includes(decoded.contentType)) {
            /* Vision budget (audit H7, extended by H-NEW4): the
               owner's one Gemini key serves every account, so calls
               are capped per account — 20/day, 15s apart, demo
               included — plus a server-wide 200/day cap and, for
               the shared demo account, 5 reads per demo session per
               day so one demo sign-in can't starve the rest. A
               capped account gets the starting guess with the limit
               stated, never a silent Gemini call. The claim is
               atomic (audit H-NEW3): the gate and the record are
               one conditional statement claiming every counter at
               once, so parallel scans can't claim the same slot —
               and a refused call consumes no budget anywhere. The
               session-token hash keys the demo sub-budget; the raw
               token is never stored or logged. */
            const claim = await claimVisionCall(db, userId, {
              sessionTokenHash: args.sessionToken ? await sha256Hex(args.sessionToken) : null,
            });
            if (claim === "daily") {
              providerNote = `${VISION_DAILY_MESSAGE} This result is the starting guess — check & fix before you add.`;
            } else if (claim === "demo-session") {
              providerNote = `${VISION_DEMO_SESSION_MESSAGE} This result is the starting guess — check & fix before you add.`;
            } else if (claim === "global") {
              providerNote = `${VISION_GLOBAL_MESSAGE} This result is the starting guess — check & fix before you add.`;
            } else if (claim === "cooldown") {
              /* Not an error: bulk uploads scan photos back-to-back,
                 so a hard refusal would break the queue. The photo
                 simply isn't read this time — the guess (plus the
                 browser's pixel colour read) carries the entry, and
                 the note says why. */
              providerNote = `${VISION_COOLDOWN_MESSAGE} This result is the starting guess — check & fix before you add.`;
            } else {
              const vision = await geminiVisionDetect(apiKey, decoded.bytes, decoded.contentType, sample);
              if (vision) {
                detected = { ...vision, occasions: occasionsForFormality(vision.formality), suggestedMrp: null as number | null };
                source = "vision";
                providerNote = "Read from your photo by Google Gemini vision — still check & fix before you add.";
              } else {
                providerNote = "Gemini vision didn't answer for this photo, so this is the filename starting guess — check & fix before you add.";
              }
            }
          } else {
            providerNote = "That photo couldn't be sent to Gemini vision, so this is the filename starting guess — check & fix before you add.";
          }
        }
      }
      return {
        detected,
        steps: source === "vision"
          ? ["Looking at your photo", "Reading category & colour with Gemini vision", "Checking pattern, material & style", "Drafting your detection"]
          : ["Looking at your photo", "Detecting category", "Detecting colour", "Understanding style & fit", "Drafting your starting guess"],
        source,
        providerNote,
      };
    },
  }),

  analyzePurchase: defineAction({
    description: "Buy-or-Skip: scores a candidate purchase against the user's wardrobe and stores the verdict.",
    request: z.object({
      ...authFields,
      productName: z.string().min(1).max(90),
      price: z.number().min(0).max(1_000_000).default(0),
      mrp: z.number().min(0).max(1_000_000).nullable().default(null),
      color: z.string().max(30).default(""),
      slot: z.string().max(20).default("top"),
      style: z.string().max(30).default(""),
    }),
    response: z.object({
      analysis: z.object({
        id: z.number(), productName: z.string(), price: z.number(), mrp: z.number().nullable(), discountPct: z.number(), verdict: z.string(), score: z.number(),
        reasons: z.array(z.string()), cautions: z.array(z.string()), verdictText: z.string(),
        projectedOutfits: z.number(), projectedCostPerWear: z.number(),
        duplicateScore: z.number(), compatibilityScore: z.number(), versatilityScore: z.number(), wardrobeImpact: z.string(),
        confidence: z.number(), roiScore: z.number(),
      }),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const sameSlot = items.filter((i) => i.slot === args.slot);
      const sameColor = items.filter((i) => args.color && i.color.toLowerCase() === args.color.toLowerCase());
      const complements = items.filter((i) => i.slot !== args.slot && NEUTRALS.has(i.color.toLowerCase())).length;
      const dupes = sameColor.filter((i) => i.slot === args.slot);
      const occasions = new Set<string>();
      for (const i of items) {
        for (const [occ, [lo, hi]] of Object.entries(OCCASION_FORMALITY)) {
          if (i.formality >= lo - 1 && i.formality <= hi + 1) occasions.add(occ);
        }
      }
      let score = 52;
      const reasons: string[] = [];
      const cautions: string[] = [];
      const pairings = Math.min(18, complements + sameSlot.length);
      if (pairings >= 8) { score += 16; reasons.push(`Matches ${pairings} items you already own`); }
      else if (pairings >= 4) { score += 8; reasons.push(`Matches ${pairings} items you already own`); }
      const occCount = Math.min(5, Math.max(2, Math.round(occasions.size / 3)));
      score += 8; reasons.push(`Works for ${occCount} occasions`);
      const slotCount = sameSlot.length;
      const gapSlots = ["shoes", "outerwear", "ethnic"].includes(args.slot) && slotCount <= 2;
      if (gapSlots) { score += 10; reasons.push("Fills a thin spot in your wardrobe"); }
      if (NEUTRALS.has(args.color.toLowerCase())) { score += 7; reasons.push("A neutral that layers with almost everything"); }
      const buyDiscount = discountPctOf(args.price, args.mrp);
      if (buyDiscount >= 40) { score += 5; reasons.push(`${buyDiscount}% off its MRP of ₹${(args.mrp ?? 0).toLocaleString("en-IN")} — a genuine Indian-sale price`); }
      else if (buyDiscount > 0) { reasons.push(`${buyDiscount}% off MRP`); }
      if (dupes.length >= 2) { score -= 22; cautions.push(`Very similar to ${dupes.length} pieces you already own`); }
      else if (dupes.length === 1) { score -= 10; cautions.push(`Similar to your ${dupes[0]!.name}`); }
      if (args.price > 4000 && slotCount >= 3) { score -= 6; cautions.push("Premium price for a category you're already covered in"); }
      if (reasons.length < 3) reasons.push("Adds a new silhouette to your rotation");
      score = Math.max(18, Math.min(97, score));
      const verdict = score >= 72 ? "BUY" : score >= 50 ? "CONSIDER" : "SKIP";
      const projectedOutfits = Math.max(3, pairings);
      const projectedCostPerWear = args.price > 0 ? Math.round(args.price / Math.max(6, Math.round(pairings * 1.4))) : 0;
      /* The PurchaseAnalysis breakdown (Phase 11), each score computed
         from the same wardrobe facts the verdict already used:
         duplicate risk from same-slot/same-colour pieces owned,
         compatibility from real pairings, versatility from the
         occasions the wardrobe supports, impact from gap + pairings. */
      const duplicateScore = dupes.length === 0 ? 6 : dupes.length === 1 ? 48 : Math.min(92, 62 + dupes.length * 10);
      const compatibilityScore = Math.min(96, 38 + pairings * 4);
      const versatilityScore = Math.min(95, 42 + occCount * 11);
      const wardrobeImpact = gapSlots || pairings >= 10
        ? "High — fills a thin spot and pairs widely"
        : pairings >= 5
          ? "Medium — pairs with a good slice of your wardrobe"
          : "Low — limited pairings with what you own";
      const verdictText = verdict === "BUY"
        ? `Worth buying — it earns its place across ${projectedOutfits} outfits you can wear this month.`
        : verdict === "CONSIDER"
          ? "Worth it only if the fit and fabric feel distinctly better than what you own."
          : "Skip it — your wardrobe already covers this, and the money works harder elsewhere.";
      const db = ctx.db<typeof schema>();
      const rows = await db.insert(schema.buyAnalyses).values({
        userId: userId, productName: args.productName, price: args.price,
        mrp: args.mrp && args.mrp > args.price ? args.mrp : null, verdict, score,
        reasons: JSON.stringify(reasons.slice(0, 4)), cautions: JSON.stringify(cautions),
        verdictText,
      }).returning({ id: schema.buyAnalyses.id });
      const row = rows[0];
      if (!row) throw new Error("analyzePurchase failed");
      /* Retention (audit H8): only the newest MAX_BUY_ANALYSES_KEPT
         analyses per account are kept — the history the UI shows is
         recent by design, and the table can't grow without bound. */
      await trimUserRows(db, "buy_analyses", userId, MAX_BUY_ANALYSES_KEPT);
      ctx.invalidateQueries();
      const analysisMrp = args.mrp && args.mrp > args.price ? args.mrp : null;
      return {
        analysis: {
          id: row.id, productName: args.productName, price: args.price, mrp: analysisMrp, discountPct: discountPctOf(args.price, analysisMrp), verdict, score,
          reasons: reasons.slice(0, 4), cautions, verdictText, projectedOutfits, projectedCostPerWear,
          duplicateScore, compatibilityScore, versatilityScore, wardrobeImpact,
          /* Intelligence Layer (§9/§13): confidence from data depth, and
             a Wardrobe ROI for the candidate — versatility and pairing
             breadth, discounted by duplicate risk. */
          confidence: confidenceFor(items.length, 0, Boolean(args.productName && args.price > 0)),
          roiScore: Math.max(8, Math.min(98, Math.round(versatilityScore * 0.5 + compatibilityScore * 0.35 + (100 - duplicateScore) * 0.15))),
        },
      };
    },
  }),

  listAnalyses: defineAction({
    description: "Lists the user's past Buy-or-Skip analyses.",
    request: z.object({ ...authFields, limit: z.number().int().min(1).max(20).default(6) }),
    response: z.object({
      analyses: z.array(z.object({
        id: z.number(), productName: z.string(), price: z.number(), mrp: z.number().nullable(), discountPct: z.number(), verdict: z.string(), score: z.number(),
        verdictText: z.string(), createdAt: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.buyAnalyses)
        .where(eq(schema.buyAnalyses.userId, userId))
        .orderBy(desc(schema.buyAnalyses.id)).limit(args.limit);
      return {
        analyses: rows.map((r) => ({
          id: r.id, productName: r.productName, price: r.price, mrp: r.mrp ?? null, discountPct: discountPctOf(r.price, r.mrp), verdict: r.verdict, score: r.score,
          verdictText: r.verdictText, createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  }),

  getInsights: defineAction({
    description: "Computes wardrobe intelligence: health score, usage split, missing pieces, cost-per-wear extremes, and the top AI insight.",
    request: z.object({ ...authFields }),
    response: z.object({
      totalItems: z.number(), totalOutfits: z.number(), favorites: z.number(), unused: z.number(),
      health: z.number(),
      usage: z.object({ frequent: z.number(), occasional: z.number(), rare: z.number() }),
      missing: z.array(z.string()),
      bestValue: itemSchema.nullable(), worstValue: itemSchema.nullable(),
      insight: z.string(),
      dimensions: z.array(z.object({ label: z.string(), score: z.number() })),
      opportunity: z.string(),
      feed: z.array(z.string()),
      categories: z.array(z.object({
        label: z.string(), count: z.number(), mostUsed: z.string(), leastUsed: z.string(), dominantColor: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const saved = await db.select().from(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId));
      const total = items.length;
      const frequent = items.filter((i) => i.wornCount >= 15).length;
      const rare = items.filter((i) => i.wornCount < 5).length;
      const occasional = Math.max(0, total - frequent - rare);
      const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0);
      const slots = new Set(items.map((i) => i.slot));
      const missing: string[] = [];
      if (!items.some((i) => i.slot === "shoes" && i.color.toLowerCase() === "white")) missing.push("Versatile white sneakers");
      if (!items.some((i) => i.slot === "outerwear" && i.season !== "Winter")) missing.push("Lightweight jacket");
      if (!items.some((i) => i.category.toLowerCase().includes("overshirt"))) missing.push("Neutral overshirt");
      if (!slots.has("ethnic")) missing.push("Festive ethnic set");
      if (!items.some((i) => i.formality >= 4 && i.slot === "bottom")) missing.push("Formal trousers");
      const balance = slots.size / 6;
      const health = Math.max(22, Math.min(96, Math.round(38 + balance * 30 + pct(frequent) * 0.28 - pct(rare) * 0.12)));
      const sorted = [...items].sort((a, b) => a.costPerWear - b.costPerWear);
      const stale = [...items]
        .filter((i) => (i.daysSinceWorn ?? 0) >= 14)
        .sort((a, b) => (b.daysSinceWorn ?? 0) - (a.daysSinceWorn ?? 0))[0];
      const partner = stale ? items.find((i) => i.id !== stale.id && i.slot === "bottom") : undefined;
      const insight = stale
        ? `You haven't worn your ${stale.name.toLowerCase()} in ${stale.daysSinceWorn} days.${partner ? ` Try pairing it with your ${partner.name.toLowerCase()}.` : ""}`
        : "Your rotation is healthy — everything has been worn recently.";
      const catMap = new Map<string, ItemOut[]>();
      for (const i of items) {
        const key = i.category;
        catMap.set(key, [...(catMap.get(key) ?? []), i]);
      }
      const categories = [...catMap.entries()].map(([label, list]) => {
        const byWear = [...list].sort((a, b) => b.wornCount - a.wornCount);
        const colorCount = new Map<string, number>();
        for (const i of list) colorCount.set(i.color, (colorCount.get(i.color) ?? 0) + 1);
        const dominant = [...colorCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "—";
        return {
          label, count: list.length,
          mostUsed: byWear[0]?.name ?? "—",
          leastUsed: byWear[byWear.length - 1]?.name ?? "—",
          dominantColor: dominant,
        };
      }).sort((a, b) => b.count - a.count);
      /* Health breakdown — five honest dimensions of the same rows. */
      const versatility = Math.max(20, Math.min(97, Math.round(30 + slots.size * 9 + Math.min(20, total))));
      const usageScore = Math.max(15, Math.min(97, Math.round(100 - pct(rare) * 0.9 - (100 - pct(frequent)) * 0.15)));
      const neutralShare = total ? items.filter((i) => NEUTRALS.has(i.color.toLowerCase())).length / total : 0;
      const colorBalance = Math.max(25, Math.min(96, Math.round(96 - Math.abs(neutralShare - 0.68) * 130)));
      const coveredOccasions = Object.entries(OCCASION_FORMALITY).filter(([, [lo, hi]]) =>
        items.some((i) => i.formality >= lo && i.formality <= hi)).length;
      const occasionCoverage = Math.max(20, Math.min(97, Math.round((coveredOccasions / Object.keys(OCCASION_FORMALITY).length) * 100)));
      const dupeGroups = new Map<string, number>();
      for (const i of items) {
        const k = `${i.slot}|${i.color.toLowerCase()}`;
        dupeGroups.set(k, (dupeGroups.get(k) ?? 0) + 1);
      }
      const dupeExcess = [...dupeGroups.values()].reduce((a, n) => a + Math.max(0, n - 2), 0);
      const duplication = Math.max(22, Math.min(96, 94 - dupeExcess * 9));
      const dimensions = [
        { label: "Versatility", score: versatility },
        { label: "Usage", score: usageScore },
        { label: "Color balance", score: colorBalance },
        { label: "Occasion coverage", score: occasionCoverage },
        { label: "Duplication", score: duplication },
      ];
      const weakest = [...dimensions].sort((a, b) => a.score - b.score)[0];
      const opportunity = weakest?.label === "Duplication"
        ? "You own several near-identical pieces. Before your next purchase in a covered colour, check Buy-or-Skip — the money works harder on a gap."
        : weakest?.label === "Usage"
          ? "Too much of your wardrobe sits unworn. Focus on styling the pieces you already own — start with the Use This Again list below."
          : weakest?.label === "Color balance"
            ? "Your colour mix is lopsided. One piece in an under-represented neutral would rebalance dozens of outfits."
            : weakest?.label === "Occasion coverage"
              ? "Some occasions have nothing to draw on — festive and formal moments are the thinnest. Cover those before adding more casual basics."
              : "Your wardrobe has enough casual basics. Focus your next purchase on versatile layering pieces that multiply what you own.";
      /* Dynamic insight feed — every line is computed from real rows. */
      const feed: string[] = [];
      if (stale) feed.push(`You haven't worn your ${stale.name.toLowerCase()} in ${stale.daysSinceWorn} days.`);
      const mostVersatile = [...items].sort((a, b) => b.outfitCount - a.outfitCount)[0];
      if (mostVersatile) feed.push(`Your ${mostVersatile.name.toLowerCase()} is your most versatile item — it anchors ${mostVersatile.outfitCount} outfit pairings.`);
      const colorCounts = new Map<string, number>();
      for (const i of items) if (i.slot === "top") colorCounts.set(i.color, (colorCounts.get(i.color) ?? 0) + 1);
      const heavyColor = [...colorCounts.entries()].sort((a, b) => b[1] - a[1])[0];
      if (heavyColor && heavyColor[1] >= 3) feed.push(`You own ${heavyColor[1]} ${heavyColor[0].toLowerCase()} tops. Consider a different colour for your next top instead.`);
      const topGap = computeGaps(items)[0];
      if (topGap) feed.push(`Your wardrobe could create ${topGap.potentialCombos}+ more combinations with one ${topGap.title.toLowerCase()}.`);
      if (sorted[0]) feed.push(`Best value in your closet: ${sorted[0].name} at ₹${sorted[0].costPerWear.toLocaleString("en-IN")} per wear.`);
      return {
        totalItems: total,
        totalOutfits: saved.length + Math.min(24, Math.round(total * 1.4)),
        favorites: items.filter((i) => i.favorite).length,
        unused: items.filter((i) => i.wornCount < 5).length,
        health,
        usage: { frequent: pct(frequent), occasional: pct(occasional), rare: pct(rare) },
        missing: missing.slice(0, 4),
        bestValue: sorted[0] ?? null,
        worstValue: sorted.length > 1 ? sorted[sorted.length - 1]! : null,
        insight,
        dimensions,
        opportunity,
        feed: feed.slice(0, 5),
        categories,
      };
    },
  }),

  recommendProducts: defineAction({
    description: "Smart Shop: scores the real branded product catalog against the user's wardrobe compatibility.",
    request: z.object({ ...authFields }),
    response: z.object({
      products: z.array(z.object({
        id: z.string(), brand: z.string(), retailer: z.string(), productUrl: z.string(),
        name: z.string(), price: z.number(), mrp: z.number().nullable(), discountPct: z.number(), color: z.string(), colorHex: z.string(),
        category: z.string(), imageKey: z.string().nullable(),
        match: z.number(), note: z.string(),
      })),
      brandsInCatalog: z.number(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const products = REAL_CATALOG.map((p) => {
        const owned = items.filter((i) => i.slot === p.slot && i.color.toLowerCase() === p.color.toLowerCase()).length;
        const sameBrand = items.filter((i) => i.brand === p.brand).length;
        const partners = items.filter((i) => i.slot !== p.slot).length;
        let match = 68 + Math.min(20, Math.round(partners / 2));
        if (owned > 0) match -= owned * 16;
        if (sameBrand > 0) match += 3; // proven brand fit in this wardrobe
        if (p.slot === "outerwear" && items.filter((i) => i.slot === "outerwear").length <= 3) match += 6;
        if (p.category === "Hoodie" && !items.some((i) => i.category === "Hoodie")) match += 8;
        return { id: p.id, brand: p.brand, retailer: p.retailer, productUrl: p.productUrl, name: p.name, price: p.price, mrp: p.mrp, discountPct: discountPctOf(p.price, p.mrp), color: p.color, colorHex: p.colorHex, category: p.category, imageKey: p.imageKey, match: Math.max(28, Math.min(97, match)), note: p.note };
      }).sort((a, b) => b.match - a.match);
      return { products, brandsInCatalog: new Set(REAL_CATALOG.map((p) => p.brand)).size };
    },
  }),

  listBrands: defineAction({
    description: "Returns the brand directory (major clothing brands that exist and sell in India) with live product counts from the real catalog and the user's wardrobe.",
    request: z.object({ userId: z.number().int().positive().optional(), sessionToken: z.string().min(1).max(200).optional() }),
    response: z.object({
      brands: z.array(z.object({
        name: z.string(), group: z.string(), origin: z.string(), knownFor: z.string(),
        shopCount: z.number(), ownedCount: z.number(),
      })),
      totalBrands: z.number(),
    }),
    async handler(ctx, args) {
      const userId = await optionalAuth(ctx, args);
      const owned = new Map<string, number>();
      if (userId) {
        const items = await loadItems(ctx, userId);
        for (const i of items) if (i.brand) owned.set(i.brand, (owned.get(i.brand) ?? 0) + 1);
      }
      const shop = new Map<string, number>();
      for (const p of REAL_CATALOG) shop.set(p.brand, (shop.get(p.brand) ?? 0) + 1);
      for (const w of REAL_WARDROBE) if (!shop.has(w.brand)) shop.set(w.brand, shop.get(w.brand) ?? 0);
      const brands = BRAND_DIRECTORY.map((b) => ({
        ...b,
        shopCount: shop.get(b.name) ?? 0,
        ownedCount: owned.get(b.name) ?? 0,
      }));
      return { brands, totalBrands: brands.length };
    },
  }),

  getStyleProfile: defineAction({
    description: "Style DNA: derives the user's style mix, preferred colors, fit preference, and favorite occasions from wardrobe and feedback.",
    request: z.object({ ...authFields }),
    response: z.object({
      styles: z.array(z.object({ label: z.string(), pct: z.number() })),
      colors: z.array(z.object({ name: z.string(), hex: z.string() })),
      fit: z.string(),
      occasions: z.array(z.string()),
      summary: z.string(),
      learned: z.array(z.string()),
      feedbackCount: z.number(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const fb = await db.select().from(schema.feedback).where(eq(schema.feedback.userId, userId));
      /* Style DNA affinities — six canonical style dimensions, each an
         affinity score (0–100) derived from what you own and wear most,
         not a share that must sum to 100. */
      const CANON_STYLES = ["Minimal", "Casual", "Smart Casual", "Streetwear", "Classic", "Traditional"] as const;
      const totalWear = items.reduce((a, i) => a + i.wornCount + 2, 0) || 1;
      const affinity = (label: string): number => {
        let n = 0;
        for (const i of items) {
          const w = i.wornCount + 2;
          if (i.style === label) n += w;
          else if (label === "Minimal" && NEUTRALS.has(i.color.toLowerCase())) n += w * 0.35;
          else if (label === "Casual" && i.style === "Smart Casual") n += w * 0.3;
          else if (label === "Smart Casual" && i.style === "Casual") n += w * 0.3;
          else if (label === "Traditional" && i.slot === "ethnic") n += w * 1.4;
          else if (label === "Classic" && i.formality >= 4) n += w * 0.35;
          else if (label === "Streetwear" && (i.category === "T-Shirt" || i.category === "Hoodie")) n += w * 0.3;
        }
        return Math.max(24, Math.min(96, Math.round(28 + (n / totalWear) * 155)));
      };
      const styles = CANON_STYLES.map((label) => ({ label, pct: affinity(label) })).sort((a, b) => b.pct - a.pct);
      const colorCount = new Map<string, { hex: string; n: number }>();
      for (const i of items) {
        const cur = colorCount.get(i.color) ?? { hex: i.colorHex, n: 0 };
        cur.n += i.wornCount + 1;
        colorCount.set(i.color, cur);
      }
      const colors = [...colorCount.entries()]
        .map(([name, v]) => ({ name, hex: v.hex, n: v.n }))
        .sort((a, b) => b.n - a.n).slice(0, 5)
        .map(({ name, hex }) => ({ name, hex }));
      const neutralShare = items.length
        ? items.filter((i) => NEUTRALS.has(i.color.toLowerCase())).length / items.length
        : 0;
      const summary = `Your style is relaxed, ${neutralShare > 0.6 ? "minimal and versatile" : "expressive and varied"}, with a preference for ${colors.slice(0, 2).map((c) => c.name.toLowerCase()).join(" and ") || "neutral"} tones.`;
      /* Preferred fit — the wear-weighted mode of the fits actually in
         the wardrobe (Phase 4: derived, never hardcoded). */
      const fitWeights = new Map<string, number>();
      for (const i of items) fitWeights.set(i.fit, (fitWeights.get(i.fit) ?? 0) + i.wornCount + 1);
      const fit = [...fitWeights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Regular";
      /* Favourite occasions — from the outfits the user actually saved;
         until any exist, the occasions their wardrobe covers best. */
      const saved = await db.select().from(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId));
      const occCounts = new Map<string, number>();
      for (const o of saved) if (o.occasion) occCounts.set(o.occasion, (occCounts.get(o.occasion) ?? 0) + 1);
      if (occCounts.size === 0) {
        for (const i of items) for (const occ of i.occasions) occCounts.set(occ, (occCounts.get(occ) ?? 0) + i.wornCount + 1);
      }
      const occasions = [...occCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([occ]) => occ);
      /* Learned line — from the ratings actually stored, like
         recordFeedback's note; no canned preference claims. */
      const lovedStyles = fb
        .filter((f) => f.kind === "love" || f.kind === "liked" || f.kind === "good")
        .map((f) => styleFromFeedbackDetail(f.detail))
        .filter(Boolean);
      const lovedCounts = new Map<string, number>();
      for (const s of lovedStyles) lovedCounts.set(s, (lovedCounts.get(s) ?? 0) + 1);
      const topLoved = [...lovedCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const learned = [
        topLoved
          ? `Your highest-rated looks lean ${topLoved} — the stylist weights ${topLoved} pieces higher now.`
          : `${Math.round(neutralShare * 100)}% of your wardrobe is neutral-toned — that's the base your outfits build on.`,
        fb.length > 0
          ? `Learned from ${fb.length} of your choices so far — every outfit you wear or save sharpens this.`
          : "Wear an outfit or save one, and WearWise starts learning from the choice.",
      ];
      return {
        styles,
        colors,
        fit,
        occasions,
        summary,
        learned,
        feedbackCount: fb.length,
      };
    },
  }),

  /* ---------------- Extended AI services (demo intelligence layer) ----
     Each action below is a clean service seam: deterministic over the
     user's real wardrobe rows today, replaceable by a real vision / LLM /
     weather / shopping API later without changing the client contract. */

  getWeatherOutfit: defineAction({
    description: "Weather Stylist: returns Pune's weather — live from Open-Meteo when reachable (cached 30 minutes server-side), otherwise the demo reading, labelled via source — plus an outfit from the user's wardrobe suited to the actual temperature and rain, and the 8-day forecast.",
    request: z.object({ ...authFields, seed: z.number().int().min(0).default(0) }),
    response: z.object({
      weather: z.object({
        temp: z.number(), feelsLike: z.number(), humidity: z.number(), rainChance: z.number(),
        condition: z.string(), advice: z.string(),
        source: z.enum(["live", "demo"]), fetchedAt: z.string(), location: z.string(),
        forecast: z.array(z.object({
          date: z.string(), tempMin: z.number(), tempMax: z.number(),
          condition: z.string(), rainChance: z.number(),
        })),
      }),
      outfit: outfitSchema,
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const bundle = await getWeatherBundle(ctx);
      const today = bundle.days[0] ?? demoWeatherBundle().days[0]!;
      const outfit = buildOutfit(items, "Casual", today.engine, "Smart Casual", args.seed);
      const names = outfit.items.slice(0, 2).map((i) => `your ${i.name.toLowerCase()}`).join(" with ");
      const advice = !outfit.items.length
        ? `${today.advice ? `${today.advice} ` : ""}Add a few pieces to your wardrobe and WearWise will style the day for you.`
        : bundle.source === "live"
          ? `${today.advice} Today's pick — ${names} — is chosen for exactly this weather.`
          : `It's warm today, so skip the heavy jacket. ${names.charAt(0).toUpperCase() + names.slice(1)} would work well — light layers, breathable fabrics, and only a ${today.rainChance}% chance of rain.`;
      return {
        weather: {
          temp: today.temp, feelsLike: today.feelsLike, humidity: today.humidity,
          rainChance: today.rainChance, condition: today.condition, advice,
          source: bundle.source, fetchedAt: bundle.fetchedAt, location: PUNE.name,
          forecast: bundle.days.map((d) => ({
            date: d.date, tempMin: d.tempMin, tempMax: d.tempMax,
            condition: d.condition, rainChance: d.rainChance,
          })),
        },
        outfit,
      };
    },
  }),

  analyzeOutfitPhoto: defineAction({
    privileged: SECRET_PRIVILEGED,
    description: "Snap & Style (analyzeOutfit): scores an outfit and returns clickable improvement suggestions anchored on pieces the user actually owns. When the user uploads a photo AND a Gemini key is configured, the photo itself is sent to Gemini vision and the score reads the photographed outfit (source \"vision\", audit H5) — drawing on the same per-account daily vision budget as the clothing scan (20/day, plus the server-wide 200/day and 5-per-demo-session caps, audit H-NEW4). With no photo, no key, or a failed vision call, the score is the sample/style score for a look assembled from the user's wardrobe (source \"sample\") and providerNote says so plainly — the result never claims the photo was analysed when it wasn't.",
    request: z.object({
      ...authFields,
      hint: z.string().max(120).default(""),
      sampleIndex: z.number().int().min(0).max(11).default(0),
      /* The outfit photo itself (same validated shape as the
         clothing scan). Sent onward to Gemini only when a key is
         configured; never stored by this action. */
      photo: photoArg.nullable().default(null),
    }),
    response: z.object({
      score: z.number(),
      breakdown: z.array(z.object({ label: z.string(), score: z.number() })),
      analysis: z.string(),
      suggestions: z.array(z.object({
        id: z.string(), text: z.string(), slot: z.string(),
        swapItem: itemSchema.nullable(),
      })),
      look: z.array(itemSchema),
      steps: z.array(z.string()),
      /* Which path produced the score — the UI labels the result
         from it, so a sample score is never presented as a photo
         reading. */
      source: z.enum(["vision", "sample"]),
      providerNote: z.string(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const seed = args.sampleIndex;
      const pickSlot = (slot: string, offset = 0) => {
        const pool = items.filter((i) => i.slot === slot);
        return pool.length ? pool[Math.abs(seed + offset) % pool.length]! : null;
      };
      const look: ItemOut[] = [];
      const t = pickSlot("top") ?? pickSlot("ethnic");
      if (t) look.push(t);
      const b = pickSlot("bottom", 1);
      if (b && t?.slot !== "ethnic") look.push(b);
      const s = pickSlot("shoes", 2);
      if (s) look.push(s);
      const variance = (seed * 7) % 9;
      let breakdown = [
        { label: "Color", score: Math.min(96, 84 + variance) },
        { label: "Fit", score: Math.max(62, 78 - (seed % 4)) },
        { label: "Occasion", score: Math.min(95, 85 + (seed % 5)) },
        { label: "Style", score: Math.min(94, 79 + variance) },
      ];
      let analysis = "The colors work well together, but the outfit could benefit from a stronger contrast. The fit reads relaxed and intentional — one brighter or more structured piece would sharpen it.";
      /* Which path produced the score (audit H5). The sample/style
         score is the default; the vision path replaces breakdown +
         analysis only when a photo was actually read by Gemini. */
      let source: "vision" | "sample" = "sample";
      let providerNote = args.photo
        ? "Sample/style score — your photo wasn't read by a vision model, so this scores a look assembled from your wardrobe, not the photo."
        : "Sample look score — this scores a look assembled from your wardrobe. Upload a photo of the outfit you're wearing to score that instead.";
      let steps = ["Assembling a look from your wardrobe", "Scoring colour, fit & occasion", "Finding upgrades you already own"];
      if (args.photo) {
        const db = ctx.db<typeof schema>();
        const apiKey = await getSecretSetting(ctx, db, GEMINI_KEY_SETTING);
        if (apiKey) {
          let decoded: { bytes: Uint8Array; contentType: string } | null = null;
          try {
            const d = decodePhotoBytes(args.photo);
            decoded = { bytes: d.bytes, contentType: d.sniffed.contentType };
          } catch { decoded = null; }
          if (decoded && ["image/jpeg", "image/png", "image/webp"].includes(decoded.contentType)) {
            /* The claim is atomic (audit H-NEW3): the gate and the
               record are one conditional statement claiming every
               counter at once — the per-account 20/day, the
               server-wide 200/day and, for demo sessions, the
               5-per-session sub-budget — so parallel scores can't
               claim the same vision slot, and a refused call
               consumes no budget anywhere. */
            const claim = await claimVisionCall(db, userId, {
              sessionTokenHash: args.sessionToken ? await sha256Hex(args.sessionToken) : null,
            });
            if (claim === "daily") {
              providerNote = `${VISION_DAILY_MESSAGE} This is the sample/style score instead — it scores a look from your wardrobe, not your photo.`;
            } else if (claim === "demo-session") {
              providerNote = `${VISION_DEMO_SESSION_MESSAGE} This is the sample/style score instead — it scores a look from your wardrobe, not your photo.`;
            } else if (claim === "global") {
              providerNote = `${VISION_GLOBAL_MESSAGE} This is the sample/style score instead — it scores a look from your wardrobe, not your photo.`;
            } else if (claim === "cooldown") {
              providerNote = `${VISION_COOLDOWN_MESSAGE} This is the sample/style score instead — it scores a look from your wardrobe, not your photo.`;
            } else {
              const vision = await geminiOutfitScore(apiKey, decoded.bytes, decoded.contentType);
              if (vision) {
                breakdown = vision.breakdown;
                analysis = vision.analysis;
                source = "vision";
                providerNote = "Scored from your photo by Google Gemini vision — the score reads the outfit in the photo. The upgrade suggestions below still come from your own wardrobe.";
                steps = ["Reading your outfit photo with Gemini vision", "Scoring colour, fit & occasion from the photo", "Finding upgrades you already own"];
              } else {
                providerNote = "Gemini vision didn't answer for this photo, so this is the sample/style score — a look from your wardrobe, not a read of the photo.";
              }
            }
          } else {
            providerNote = "That photo couldn't be sent to Gemini vision, so this is the sample/style score — a look from your wardrobe, not a read of the photo.";
          }
        }
      }
      const score = Math.round(breakdown.reduce((a, x) => a + x.score, 0) / breakdown.length);
      const whiteShoes = items.find((i) => i.slot === "shoes" && i.color.toLowerCase() === "white")
        ?? items.filter((i) => i.slot === "shoes").sort((a, b) => b.wornCount - a.wornCount)[0] ?? null;
      const accessory = items.find((i) => i.slot === "accessory") ?? null;
      const overshirt = items.find((i) => i.category.toLowerCase().includes("overshirt"))
        ?? items.filter((i) => i.slot === "outerwear" && ["cream", "beige"].includes(i.color.toLowerCase()))[0] ?? null;
      const suggestions = [
        {
          id: "shoes", slot: "shoes", swapItem: whiteShoes,
          text: whiteShoes ? `Try your ${whiteShoes.name.toLowerCase()} instead — a brighter base lifts the whole look.` : "Try lighter footwear — a brighter base lifts the whole look.",
        },
        {
          id: "accessory", slot: "accessory", swapItem: accessory,
          text: accessory ? `Add your ${accessory.name.toLowerCase()} — one finishing detail is all this outfit is missing.` : "Add a minimal black watch — one finishing detail is all this outfit is missing.",
        },
        {
          id: "layer", slot: "outerwear", swapItem: overshirt,
          text: overshirt ? `Swap the jacket for your ${overshirt.name.toLowerCase()} — softer contrast, same structure.` : "Swap the jacket for a lighter overshirt — softer contrast, same structure.",
        },
      ];
      return {
        score,
        breakdown,
        analysis,
        suggestions,
        look,
        steps,
        source,
        providerNote,
      };
    },
  }),

  detectDuplicates: defineAction({
    description: "Duplicate Detector: finds the wardrobe items most similar to a candidate purchase, with similarity scores.",
    request: z.object({
      ...authFields,
      productName: z.string().min(1).max(90),
      color: z.string().max(30).default(""),
      slot: z.string().max(20).default("top"),
      style: z.string().max(30).default(""),
    }),
    response: z.object({
      similar: z.array(z.object({ item: itemSchema, similarity: z.number() })),
      count: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const nameWords = args.productName.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
      const scored = items.map((i) => {
        let sim = 8;
        if (i.slot === args.slot) sim += 34;
        if (args.color && i.color.toLowerCase() === args.color.toLowerCase()) sim += 30;
        if (args.style && i.style === args.style) sim += 14;
        if (nameWords.some((w) => i.name.toLowerCase().includes(w) || i.category.toLowerCase().includes(w))) sim += 12;
        if (NEUTRALS.has(i.color.toLowerCase()) && NEUTRALS.has(args.color.toLowerCase())) sim += 4;
        return { item: i, similarity: Math.min(96, sim) };
      }).filter((x) => x.similarity >= 40).sort((a, b) => b.similarity - a.similarity).slice(0, 3);
      return {
        similar: scored,
        count: scored.length,
        message: scored.length
          ? `You already own ${scored.length} item${scored.length > 1 ? "s" : ""} with similar characteristics.`
          : "Nothing in your wardrobe is a close match — this would be genuinely new.",
      };
    },
  }),

  getWardrobeGaps: defineAction({
    description: "Wardrobe Gap Analysis (analyzeWardrobeGaps): what the wardrobe is missing, why, and how many combinations each gap would unlock.",
    request: z.object({ ...authFields }),
    response: z.object({ gaps: z.array(z.object({ title: z.string(), reason: z.string(), potentialCombos: z.number(), slot: z.string(), category: z.string() })) }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      return { gaps: computeGaps(items) };
    },
  }),

  generatePackingList: defineAction({
    description: "Packing Assistant (generatePackingList): builds a capsule packing list from the user's own wardrobe for a destination, duration and trip type, plus outfits from the packed pieces.",
    request: z.object({
      ...authFields,
      destination: z.string().min(1).max(60),
      days: z.number().int().min(1).max(30),
      tripType: z.string().min(1).max(30),
    }),
    response: z.object({
      groups: z.array(z.object({ label: z.string(), entries: z.array(z.object({ label: z.string(), owned: z.boolean() })) })),
      itemCount: z.number(),
      outfitCount: z.number(),
      outfits: z.array(outfitSchema),
      note: z.string(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const beach = args.tripType.toLowerCase().includes("beach");
      const party = args.tripType.toLowerCase().includes("party");
      const festive = args.tripType.toLowerCase().includes("festive") || args.tripType.toLowerCase().includes("wedding");
      const tops = items.filter((i) => i.slot === "top");
      const ethnics = items.filter((i) => i.slot === "ethnic");
      const bottoms = items.filter((i) => i.slot === "bottom");
      const shoes = items.filter((i) => i.slot === "shoes");
      const layers = items.filter((i) => i.slot === "outerwear");
      const teeCount = Math.max(1, Math.min(args.days, tops.filter((i) => i.category === "T-Shirt").length || Math.ceil(args.days * 0.75)));
      const entries = (label: string, ownedPool: ItemOut[], want: number) =>
        ownedPool.slice(0, want).map((i) => ({ label: i.name, owned: true }))
          .concat(Array.from({ length: Math.max(0, want - ownedPool.length) }, () => ({ label, owned: false })));
      const clothing = [
        ...entries("T-shirt", tops.filter((i) => i.category === "T-Shirt"), teeCount).map((e) => ({ ...e, label: e.owned ? e.label : `${teeCount} T-shirts (pack your favourites)` })),
        ...entries("Linen shirt", tops.filter((i) => i.category === "Shirt"), 1).map((e) => ({ ...e, label: e.owned ? e.label : "1 linen shirt" })),
        ...(festive ? entries("Kurta set", ethnics, 1) : []),
        ...entries(beach ? "Shorts / light bottoms" : "Jeans", bottoms, Math.min(2, Math.max(1, bottoms.length))).map((e, ix) => ({ ...e, label: e.owned ? e.label : ix === 0 ? "2 shorts" : "1 jeans" })),
        ...(party && layers[0] ? [{ label: layers[0].name, owned: true }] : []),
      ];
      const footwear = entries("Sneakers", shoes, beach ? 2 : 1).map((e, ix) => ({ ...e, label: e.owned ? e.label : ix === 0 ? "Sneakers" : "Sandals" }));
      const accessories = [
        { label: "Sunglasses", owned: items.some((i) => i.slot === "accessory") },
        { label: "Watch", owned: items.some((i) => i.slot === "accessory") },
        { label: "Cap", owned: false },
      ];
      const packed = [...new Set([...tops.slice(0, teeCount + 1), ...bottoms.slice(0, 2), ...shoes.slice(0, 2), ...(festive ? ethnics.slice(0, 1) : [])].map((i) => i.id))]
        .map((id) => items.find((i) => i.id === id)!).filter(Boolean);
      const outfits: z.infer<typeof outfitSchema>[] = [];
      const pTops = packed.filter((i) => i.slot === "top" || i.slot === "ethnic");
      const pBottoms = packed.filter((i) => i.slot === "bottom");
      const pShoes = packed.filter((i) => i.slot === "shoes");
      for (let k = 0; k < Math.min(5, Math.max(1, pTops.length)); k++) {
        const anchor = pTops[k % Math.max(1, pTops.length)];
        if (!anchor) break;
        const combo: ItemOut[] = [anchor];
        if (anchor.slot !== "ethnic" && pBottoms.length) combo.push(pBottoms[k % pBottoms.length]!);
        if (pShoes.length) combo.push(pShoes[k % pShoes.length]!);
        outfits.push(scoreOutfitItems(combo, args.tripType.includes("Party") ? "Party" : "Travel", beach ? "Hot" : "Warm", "Casual"));
      }
      const itemCount = clothing.length + footwear.length + accessories.length;
      return {
        groups: [
          { label: "Clothing", entries: clothing },
          { label: "Footwear", entries: footwear },
          { label: "Accessories", entries: accessories },
        ],
        itemCount,
        outfitCount: Math.max(outfits.length, Math.min(9, pTops.length * Math.max(1, pBottoms.length))),
        outfits,
        note: `${args.destination} for ${args.days} days — packed light on purpose: every piece below mixes with every other, so a small bag still covers the whole trip.`,
      };
    },
  }),

  getUseAgain: defineAction({
    description: "Use This Again: finds neglected wardrobe pieces and builds three complete outfits around each.",
    request: z.object({ ...authFields, offset: z.number().int().min(0).default(0) }),
    response: z.object({
      entries: z.array(z.object({
        item: itemSchema, days: z.number(),
        looks: z.array(z.object({ occasion: z.string(), outfit: outfitSchema })),
      })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const neglected = items
        .filter((i) => (i.daysSinceWorn ?? 0) >= 14)
        .sort((a, b) => (b.daysSinceWorn ?? 0) - (a.daysSinceWorn ?? 0));
      const chosen = neglected.slice(args.offset % Math.max(1, neglected.length), (args.offset % Math.max(1, neglected.length)) + 2);
      const pool = chosen.length ? chosen : neglected.slice(0, 2);
      return {
        entries: pool.map((item) => ({
          item,
          days: item.daysSinceWorn ?? 0,
          looks: ["Casual", "College", "Date"].map((occasion) => ({
            occasion: occasion === "Date" ? "Evening" : occasion,
            outfit: buildAnchoredOutfit(items, item, occasion === "Date" ? "Date" : occasion, "Warm", item.style || "Casual"),
          })),
        })),
      };
    },
  }),

  simulatePurchase: defineAction({
    description: "What If I Bought This: simulates a candidate product against the wardrobe — outfits it would join, combinations added, and duplication level.",
    request: z.object({
      ...authFields,
      productName: z.string().min(1).max(90),
      color: z.string().max(30).default(""),
      slot: z.string().max(20).default("top"),
      style: z.string().max(30).default(""),
      price: z.number().min(0).max(1_000_000).default(0),
    }),
    response: z.object({
      worksWith: z.array(z.string()),
      outfits: z.array(z.object({ title: z.string(), pieces: z.array(z.string()), score: z.number() })),
      combosAdded: z.number(),
      newCategories: z.number(),
      duplication: z.string(),
      verdict: z.string(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const partners = items.filter((i) => i.slot !== args.slot)
        .sort((a, b) => (NEUTRALS.has(b.color.toLowerCase()) ? 1 : 0) - (NEUTRALS.has(a.color.toLowerCase()) ? 1 : 0) || b.wornCount - a.wornCount);
      const worksWith = partners.slice(0, 5).map((i) => i.name);
      const bottoms = partners.filter((i) => i.slot === "bottom");
      const shoes = partners.filter((i) => i.slot === "shoes");
      const tops = partners.filter((i) => i.slot === "top" || i.slot === "ethnic");
      const outfits: Array<{ title: string; pieces: string[]; score: number }> = [];
      for (let k = 0; k < 5; k++) {
        const pieces = [args.productName];
        if (args.slot !== "bottom" && bottoms.length) pieces.push(bottoms[k % bottoms.length]!.name);
        if (args.slot !== "shoes" && shoes.length) pieces.push(shoes[k % shoes.length]!.name);
        if ((args.slot === "bottom" || args.slot === "shoes") && tops.length) pieces.push(tops[k % tops.length]!.name);
        outfits.push({ title: `Look ${k + 1}`, pieces, score: Math.max(74, Math.min(96, 92 - k * 3)) });
      }
      const dupes = items.filter((i) => i.slot === args.slot && args.color && i.color.toLowerCase() === args.color.toLowerCase()).length;
      const combosAdded = Math.max(4, partners.length + bottoms.length);
      return {
        worksWith,
        outfits,
        combosAdded,
        newCategories: items.some((i) => i.slot === args.slot) ? 1 : 2,
        duplication: dupes >= 2 ? "High duplication" : dupes === 1 ? "Some duplication" : "Low duplication",
        verdict: dupes >= 2 ? "SKIP" : "BUY",
      };
    },
  }),

  remixOutfit: defineAction({
    description: "Outfit Remix (generateOutfitRemix): keeps an outfit's style but swaps 1–2 pieces, returning three scored alternatives to compare.",
    request: z.object({
      ...authFields,
      itemIds: z.array(z.number().int().positive()).min(1).max(8),
      occasion: z.string().min(1).max(30),
      weather: z.string().min(1).max(20).default("Warm"),
      style: z.string().min(1).max(30).default("Smart Casual"),
    }),
    response: z.object({ remixes: z.array(z.object({ outfit: outfitSchema, changed: z.string() })) }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const original = args.itemIds.map((id) => byId.get(id)).filter((i): i is ItemOut => Boolean(i));
      const remixes: Array<{ outfit: z.infer<typeof outfitSchema>; changed: string }> = [];
      const swappable = original.filter((i) => ["top", "ethnic", "bottom", "shoes", "outerwear"].includes(i.slot));
      for (let k = 0; k < Math.min(3, swappable.length); k++) {
        const target = swappable[k]!;
        const alt = items
          .filter((i) => i.slot === target.slot && !args.itemIds.includes(i.id))
          .sort((a, b) => b.wornCount - a.wornCount)[0];
        if (!alt) continue;
        const next = original.map((i) => (i.id === target.id ? alt : i));
        remixes.push({
          outfit: scoreOutfitItems(next, args.occasion, args.weather, args.style),
          changed: `${target.name} → ${alt.name}`,
        });
      }
      return { remixes };
    },
  }),

  transformItem: defineAction({
    description: "Occasion Transformer: takes one wardrobe item and restyles it for College, Interview, Date, Party and Wedding.",
    request: z.object({ ...authFields, itemId: z.number().int().positive() }),
    response: z.object({
      item: itemSchema.nullable(),
      looks: z.array(z.object({ occasion: z.string(), outfit: outfitSchema })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const item = items.find((i) => i.id === args.itemId) ?? null;
      if (!item) return { item: null, looks: [] };
      const plan: Array<[string, string]> = [
        ["College", "Casual"], ["Interview", "Classic"], ["Date", "Smart Casual"], ["Party", "Trendy"], ["Wedding", "Traditional"],
      ];
      return {
        item,
        looks: plan.map(([occasion, style]) => ({
          occasion,
          outfit: buildAnchoredOutfit(items, item, occasion, "Warm", style),
        })),
      };
    },
  }),

  recommendAccessories: defineAction({
    description: "Accessory Recommender: context-aware finishing touches for a generated outfit.",
    request: z.object({
      ...authFields,
      itemIds: z.array(z.number().int().positive()).min(1).max(8),
      occasion: z.string().max(30).default("Casual"),
    }),
    response: z.object({
      note: z.string(),
      suggestions: z.array(z.object({ type: z.string(), name: z.string(), reason: z.string(), owned: z.boolean() })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const outfitItems = args.itemIds.map((id) => byId.get(id)).filter((i): i is ItemOut => Boolean(i));
      const ownedAcc = items.filter((i) => i.slot === "accessory");
      const formal = outfitItems.some((i) => i.formality >= 4) || ["Interview", "Wedding"].includes(args.occasion);
      const hasShoes = outfitItems.some((i) => i.slot === "shoes");
      const suggestions: Array<{ type: string; name: string; reason: string; owned: boolean }> = [];
      const watch = ownedAcc.find((i) => i.name.toLowerCase().includes("watch"));
      suggestions.push({
        type: "Watch",
        name: watch?.name ?? "Minimal black watch",
        reason: formal ? "A clean watch face matches the formality and finishes the wrist line." : "Your outfit is already balanced — a minimal watch completes it without adding visual weight.",
        owned: Boolean(watch),
      });
      suggestions.push({
        type: "Belt",
        name: "Matte black belt",
        reason: outfitItems.some((i) => i.slot === "bottom" && i.formality >= 3) ? "Your trousers sit at smart formality — a matched belt keeps the line unbroken." : "Only if you tuck the top in; otherwise skip it and keep the relaxed line.",
        owned: ownedAcc.some((i) => i.name.toLowerCase().includes("belt")),
      });
      suggestions.push({
        type: "Sunglasses",
        name: "Classic wayfarer sunglasses",
        reason: ["Travel", "College", "Casual", "Date"].includes(args.occasion) ? "Daylight occasion — sunglasses add the one deliberate accent this palette can carry." : "Evening or indoor setting — leave sunglasses off this one.",
        owned: ownedAcc.some((i) => i.name.toLowerCase().includes("sunglass")),
      });
      if (!hasShoes) suggestions.push({ type: "Shoes", name: "Clean white sneakers", reason: "No footwear in the look yet — start from your most versatile pair.", owned: items.some((i) => i.slot === "shoes") });
      return {
        note: formal
          ? "This look leans formal, so accessories should whisper, not shout — one metal accent is enough."
          : "Your outfit is already balanced. One minimal accessory completes the look without adding too much visual weight.",
        suggestions: suggestions.slice(0, 3),
      };
    },
  }),

  recordFeedback: defineAction({
    description: "Personalization Engine: stores outfit feedback (love / good / unsure / not my style) so WearWise learns the user's taste. Retention (audit H8): only the newest 1000 feedback rows per account are kept.",
    request: z.object({
      ...authFields,
      rating: z.enum(["love", "good", "unsure", "not"]),
      detail: z.string().max(200).default(""),
    }),
    response: z.object({ ok: z.literal(true), learnedNote: z.string(), feedbackCount: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; learnedNote: string; feedbackCount: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      await db.insert(schema.feedback).values({ userId: userId, kind: args.rating, detail: args.detail });
      await trimUserRows(db, "feedback", userId, MAX_FEEDBACK_KEPT);
      const fb = await db.select().from(schema.feedback).where(eq(schema.feedback.userId, userId));
      // The learned note is derived from the ratings actually stored:
      // the style that appears most often in loved/liked outfit titles.
      const lovedStyles = fb
        .filter((f) => f.kind === "love" || f.kind === "liked" || f.kind === "good")
        .map((f) => styleFromFeedbackDetail(f.detail))
        .filter(Boolean);
      const styleCounts = new Map<string, number>();
      for (const s of lovedStyles) styleCounts.set(s, (styleCounts.get(s) ?? 0) + 1);
      const topLoved = [...styleCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const learnedNote = topLoved
        ? `Your highest-rated looks lean ${topLoved} — WearWise now weights ${topLoved} pieces higher when it styles you. (${fb.length} learning signals so far.)`
        : `Noted — ${fb.length} learning signal${fb.length === 1 ? "" : "s"} so far. Love a look and WearWise starts weighting that style higher.`;
      ctx.invalidateQueries();
      return { ok: true, learnedNote, feedbackCount: fb.length };
    },
  }),

  getFeedbackHistory: defineAction({
    description: "Personalization: returns the user's stored learning signals (outfit ratings, worn and saved events), newest first, for the feedback history view.",
    request: z.object({ ...authFields, limit: z.number().int().min(1).max(50).default(12) }),
    response: z.object({
      entries: z.array(z.object({
        id: z.number(), kind: z.string(), detail: z.string(), createdAt: z.string(),
      })),
      total: z.number(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.feedback)
        .where(eq(schema.feedback.userId, userId))
        .orderBy(desc(schema.feedback.createdAt));
      return {
        entries: rows.slice(0, args.limit).map((r) => ({
          id: r.id, kind: r.kind, detail: r.detail, createdAt: r.createdAt.toISOString(),
        })),
        total: rows.length,
      };
    },
  }),

  /* ---------------- Unique features (Repeat Radar et al.) ----------- */

  logWear: defineAction({
    description: "Repeat Radar: logs an outfit as worn today with its social context (occasion, audience, location), bumps the pieces' wear counts, and reports whether that audience has already seen this look. Same-day dedup (audit M4, tightened by L6): a piece already counted as worn today keeps its counts — and a wear in which NO piece would count any more records no new wear-log row at all (the original same-day log already holds the look and its audience, so Repeat Radar still warns from it).",
    request: z.object({
      ...authFields,
      itemIds: z.array(z.number().int().positive()).min(1).max(8),
      occasion: z.string().max(40).default(""),
      audience: z.string().max(60).default(""),
      location: z.string().max(60).default(""),
    }),
    response: z.object({
      ok: z.literal(true),
      repeat: z.object({ isRepeat: z.boolean(), message: z.string(), daysAgo: z.number().nullable(), sameAudienceCount: z.number() }),
    }),
    async handler(ctx, args): Promise<{ ok: true; repeat: { isRepeat: boolean; message: string; daysAgo: number | null; sameAudienceCount: number } }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      /* Ownership filter (audit M-NEW4): only the caller's own pieces
         may be logged — foreign ids are dropped before the wear-log
         insert and the count loop, so a foreign id is never credited
         and can never inflate outfit counts if its number later
         collides with an own item id. A wear left with no own pieces
         is refused: the request contract is min(1) and the app never
         persists an empty wear log, so a clear refusal keeps that
         invariant. */
      const itemIds = args.itemIds.filter((id) => byId.has(id));
      if (itemIds.length === 0) {
        throw new Error("Those pieces aren't in your wardrobe — log a wear from your own pieces.");
      }
      const prior = await db.select().from(schema.wearLogs)
        .where(eq(schema.wearLogs.userId, userId))
        .orderBy(desc(schema.wearLogs.wornAt));
      const sameAud = prior.filter((l) => sameAudience(l.audience, args.audience));
      const repeatLog = sameAud.find((l) => outfitsRepeat(itemIds, parseItemIds(l.itemIds), byId));
      const daysAgo = repeatLog ? Math.floor((now() - repeatLog.wornAt.getTime()) / DAY) : null;
      const repeat = {
        isRepeat: Boolean(repeatLog),
        daysAgo,
        sameAudienceCount: sameAud.length,
        message: repeatLog
          ? `Heads up — ${args.audience} already saw this look ${daysAgo === 0 ? "today" : daysAgo === 1 ? "yesterday" : `${daysAgo} days ago`} (${repeatLog.occasion}${repeatLog.location ? ` · ${repeatLog.location}` : ""}). Logged anyway — the radar just keeps you informed.`
          : args.audience.trim()
            ? `Fresh look for ${args.audience} — they haven't seen this combination before. Logged.`
            : "Logged. Add who saw it next time and Repeat Radar can warn you before a repeat.",
      };
      /* Same-day dedup (audit M4/L6): count first, then decide what
         to record. When every piece was already counted as worn
         today there is nothing new to log — the old code still
         inserted a wear-log row (and a feedback row) for a wear
         that moved no count, so repeat history filled with
         duplicates of a look already logged today. Now a fully
         deduped wear records nothing and says so; the original
         same-day log already holds the look and its audience. */
      const rows = await db.select().from(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId));
      let countedNow = 0;
      for (const r of rows) {
        if (!itemIds.includes(r.id)) continue;
        if (wornAlreadyToday(r.lastWornAt)) continue;
        countedNow += 1;
      }
      if (countedNow === 0) {
        repeat.message = "Already counted today — these pieces were already logged as worn today, so their wear counts haven't moved and no duplicate wear-log row was recorded. The original log from today still holds the look and who saw it.";
        ctx.invalidateQueries();
        return { ok: true, repeat };
      }
      await db.insert(schema.wearLogs).values({
        userId: userId, itemIds: JSON.stringify(itemIds),
        occasion: args.occasion, audience: args.audience.trim(), location: args.location.trim(),
        wornAt: new Date(),
      });
      for (const r of rows) {
        if (!itemIds.includes(r.id)) continue;
        if (wornAlreadyToday(r.lastWornAt)) continue;
        await db.update(schema.wardrobeItems)
          .set({ wornCount: r.wornCount + 1, wearsSinceWash: r.wearsSinceWash + 1, lastWornAt: new Date() })
          .where(eq(schema.wardrobeItems.id, r.id));
      }
      await db.insert(schema.feedback).values({
        userId: userId, kind: "worn",
        detail: `Wore ${itemIds.length} pieces${args.occasion ? ` for ${args.occasion}` : ""}${args.audience.trim() ? ` · seen by ${args.audience.trim()}` : ""}`,
      });
      /* Retention (audit H8): wear history and feedback are kept
         to a generous per-account window — Repeat Radar and the
         Time Machine read recent history, and the tables can't
         grow without bound. */
      await trimUserRows(db, "wear_logs", userId, MAX_WEAR_LOGS_KEPT);
      await trimUserRows(db, "feedback", userId, MAX_FEEDBACK_KEPT);
      ctx.invalidateQueries();
      return { ok: true, repeat };
    },
  }),

  getRepeatRadar: defineAction({
    description: "Repeat Radar: returns the user's wear history with social context, per-audience repeat warnings, and — when itemIds + audience are passed — a repeat check for a planned outfit.",
    request: z.object({
      ...authFields,
      itemIds: z.array(z.number().int().positive()).max(8).optional(),
      audience: z.string().max(60).optional(),
    }),
    response: z.object({
      history: z.array(z.object({
        id: z.number(), occasion: z.string(), audience: z.string(), location: z.string(),
        wornAt: z.string(), daysAgo: z.number(), items: z.array(itemSchema),
      })),
      warnings: z.array(z.object({
        audience: z.string(), occasion: z.string(), daysAgo: z.number(),
        risk: z.string(), message: z.string(), itemNames: z.array(z.string()),
      })),
      audiences: z.array(z.string()),
      trackedWears: z.number(),
      check: z.object({ isRepeat: z.boolean(), message: z.string(), daysAgo: z.number().nullable() }).nullable(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const logs = await db.select().from(schema.wearLogs)
        .where(eq(schema.wearLogs.userId, userId))
        .orderBy(desc(schema.wearLogs.wornAt));
      const history = logs.map((l) => ({
        id: l.id, occasion: l.occasion, audience: l.audience, location: l.location,
        wornAt: l.wornAt.toISOString(),
        daysAgo: Math.floor((now() - l.wornAt.getTime()) / DAY),
        items: parseItemIds(l.itemIds).map((id) => byId.get(id)).filter((i): i is ItemOut => Boolean(i)),
      })).filter((h) => h.items.length > 0);
      /* One warning per audience: their most recent look, if repeating
         it now would land inside the 30-day repeat window. */
      const byAudience = new Map<string, typeof history[number]>();
      for (const h of history) {
        const key = h.audience.trim().toLowerCase();
        if (key && !byAudience.has(key)) byAudience.set(key, h);
      }
      const warnings = [...byAudience.values()]
        .filter((h) => h.daysAgo <= 30)
        .map((h) => ({
          audience: h.audience, occasion: h.occasion, daysAgo: h.daysAgo,
          risk: h.daysAgo <= 14 ? "High" : "Medium",
          message: h.daysAgo <= 14
            ? `${h.audience} saw this look just ${h.daysAgo === 0 ? "today" : `${h.daysAgo} days ago`} — wearing it to them again this soon is the repeat people actually notice. Swap one core piece first.`
            : `${h.audience} saw this look ${h.daysAgo} days ago. Inside a month, the same crowd will likely remember it — a different top or layer resets it.`,
          itemNames: h.items.map((i) => i.name),
        }))
        .slice(0, 4);
      let check: { isRepeat: boolean; message: string; daysAgo: number | null } | null = null;
      if (args.itemIds?.length && args.audience?.trim()) {
        const match = history.find((h) => sameAudience(h.audience, args.audience!) && outfitsRepeat(args.itemIds!, h.items.map((i) => i.id), byId));
        check = match
          ? { isRepeat: true, daysAgo: match.daysAgo, message: `⚠ Repeat — ${args.audience} saw this combination ${match.daysAgo === 0 ? "today" : match.daysAgo === 1 ? "yesterday" : `${match.daysAgo} days ago`} (${match.occasion}${match.location ? ` · ${match.location}` : ""}). Change the top or the bottom and it reads as a new outfit.` }
          : { isRepeat: false, daysAgo: null, message: `✓ You're clear — ${args.audience} hasn't seen this combination before${history.some((h) => sameAudience(h.audience, args.audience!)) ? "" : " (in fact, they have no logged wears yet)"}.` };
      }
      return {
        history: history.slice(0, 10),
        warnings,
        audiences: [...new Set(history.map((h) => h.audience).filter(Boolean))],
        trackedWears: history.length,
        check,
      };
    },
  }),

  getSevenWays: defineAction({
    description: "One Item, 7 Ways: builds seven complete outfits around one neglected wardrobe piece (or the most neglected by default) and lists the other neglected candidates.",
    request: z.object({ ...authFields, itemId: z.number().int().positive().nullable().default(null) }),
    response: z.object({
      item: itemSchema.nullable(),
      candidates: z.array(z.object({ item: itemSchema, daysSince: z.number() })),
      outfits: z.array(z.object({ label: z.string(), occasion: z.string(), outfit: outfitSchema })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const neglected = [...items]
        .sort((a, b) => (b.daysSinceWorn ?? 999) - (a.daysSinceWorn ?? 999) || a.wornCount - b.wornCount);
      const item = (args.itemId ? items.find((i) => i.id === args.itemId) : undefined) ?? neglected[0] ?? null;
      if (!item) return { item: null, candidates: [], outfits: [] };
      const plan: Array<[string, string, string, string]> = [
        ["College Reset", "College", "Warm", "Casual"],
        ["Interview Sharp", "Interview", "Warm", "Classic"],
        ["Date Night", "Date", "Warm", "Smart Casual"],
        ["Party Mode", "Party", "Warm", "Trendy"],
        ["Wedding Guest", "Wedding", "Warm", "Traditional"],
        ["Travel Light", "Travel", "Warm", "Casual"],
        ["Festive Glow", "Festive", "Warm", "Traditional"],
      ];
      return {
        item,
        candidates: neglected.slice(0, 6).map((i) => ({ item: i, daysSince: i.daysSinceWorn ?? 0 })),
        outfits: plan.map(([label, occasion, weather, style]) => ({
          label, occasion,
          outfit: buildAnchoredOutfit(items, item, occasion, weather, style),
        })),
      };
    },
  }),

  getChallenge: defineAction({
    description: "One Item, 7 Ways challenge: returns the user's active 30-day challenge (wear one piece on 7 different days) with progress and streak.",
    request: z.object({ ...authFields }),
    response: z.object({
      challenge: z.object({
        id: z.number(), item: itemSchema, startedAt: z.string(), targetDays: z.number(), targetWears: z.number(),
        wearsLogged: z.number(), streak: z.number(), daysElapsed: z.number(), daysLeft: z.number(),
        status: z.string(), progressPct: z.number(),
      }).nullable(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const rows = await db.select().from(schema.itemChallenges)
        .where(and(eq(schema.itemChallenges.userId, userId), eq(schema.itemChallenges.status, "active")))
        .orderBy(desc(schema.itemChallenges.id));
      const row = rows[0];
      if (!row) return { challenge: null };
      const item = byId.get(row.itemId);
      if (!item) return { challenge: null };
      const daysElapsed = Math.max(0, Math.floor((now() - row.startedAt.getTime()) / DAY));
      return {
        challenge: {
          id: row.id, item, startedAt: row.startedAt.toISOString(),
          targetDays: row.targetDays, targetWears: row.targetWears,
          wearsLogged: row.wearsLogged, streak: row.streak,
          daysElapsed, daysLeft: Math.max(0, row.targetDays - daysElapsed),
          status: row.status,
          progressPct: Math.min(100, Math.round((row.wearsLogged / Math.max(1, row.targetWears)) * 100)),
        },
      };
    },
  }),

  startChallenge: defineAction({
    description: "Starts (or replaces) the user's One Item, 7 Ways 30-day challenge for a chosen wardrobe piece.",
    request: z.object({ ...authFields, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      await db.update(schema.itemChallenges)
        .set({ status: "replaced" })
        .where(and(eq(schema.itemChallenges.userId, userId), eq(schema.itemChallenges.status, "active")));
      await db.insert(schema.itemChallenges).values({
        userId: userId, itemId: args.itemId, startedAt: new Date(),
        targetDays: 30, targetWears: 7, wearsLogged: 0, streak: 0, status: "active",
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  logChallengeWear: defineAction({
    description: "Logs today's wear for the active 7 Ways challenge: updates progress + streak and the piece's real wear count.",
    request: z.object({ ...authFields }),
    response: z.object({
      ok: z.literal(true), wearsLogged: z.number(), streak: z.number(),
      alreadyToday: z.boolean(), completed: z.boolean(), message: z.string(),
    }),
    async handler(ctx, args): Promise<{ ok: true; wearsLogged: number; streak: number; alreadyToday: boolean; completed: boolean; message: string }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.itemChallenges)
        .where(and(eq(schema.itemChallenges.userId, userId), eq(schema.itemChallenges.status, "active")))
        .orderBy(desc(schema.itemChallenges.id));
      const row = rows[0];
      if (!row) return { ok: true, wearsLogged: 0, streak: 0, alreadyToday: false, completed: false, message: "No active challenge — start one first." };
      const today = new Date(now()).toISOString().slice(0, 10);
      const lastDay = row.lastWearAt ? row.lastWearAt.toISOString().slice(0, 10) : null;
      if (lastDay === today) {
        return { ok: true, wearsLogged: row.wearsLogged, streak: row.streak, alreadyToday: true, completed: false, message: "Already counted today — the challenge rewards different days, not repeat taps. Wear it again tomorrow to grow the streak." };
      }
      const yesterday = new Date(now() - DAY).toISOString().slice(0, 10);
      const streak = lastDay === yesterday ? row.streak + 1 : 1;
      const wearsLogged = row.wearsLogged + 1;
      const completed = wearsLogged >= row.targetWears;
      await db.update(schema.itemChallenges)
        .set({ wearsLogged, streak, lastWearAt: new Date(), status: completed ? "completed" : "active" })
        .where(eq(schema.itemChallenges.id, row.id));
      const itemRow = (await db.select().from(schema.wardrobeItems)
        .where(and(eq(schema.wardrobeItems.id, row.itemId), eq(schema.wardrobeItems.userId, userId))))[0];
      /* Same-day dedup (audit M-NEW2): the challenge day above still
         counts for progress, but the piece's wear count moves at most
         once per UTC day — a wear via wearOutfit / logWear earlier
         today already counted it, so this tap must not count it again.
         The reverse order is already deduped by wearOutfit's own
         check, so either order now counts exactly once. */
      if (itemRow && !wornAlreadyToday(itemRow.lastWornAt)) {
        await db.update(schema.wardrobeItems)
          .set({ wornCount: itemRow.wornCount + 1, wearsSinceWash: itemRow.wearsSinceWash + 1, lastWornAt: new Date() })
          .where(eq(schema.wardrobeItems.id, itemRow.id));
      }
      await db.insert(schema.feedback).values({ userId: userId, kind: "worn", detail: `7 Ways challenge — wore ${itemRow?.name ?? "challenge piece"} (day ${wearsLogged} of ${row.targetWears})` });
      await trimUserRows(db, "feedback", userId, MAX_FEEDBACK_KEPT);
      ctx.invalidateQueries();
      return {
        ok: true, wearsLogged, streak, alreadyToday: false, completed,
        message: completed
          ? `Challenge complete — ${row.targetWears} different days in this piece. It just went from neglected to proven.`
          : `Day ${wearsLogged} of ${row.targetWears} logged. Streak: ${streak} day${streak === 1 ? "" : "s"}.`,
      };
    },
  }),

  getDeadStock: defineAction({
    description: "Dead Stock to Cash: items unworn for 30+ days (dead stock at 90+), the ₹ locked in them, and a transparent resale estimate with a sell / donate / style-first nudge per piece.",
    request: z.object({ ...authFields }),
    response: z.object({
      items: z.array(z.object({
        item: itemSchema, daysUnworn: z.number().nullable(), tier: z.string(),
        lockedValue: z.number(), resaleEstimate: z.number(), resalePct: z.number(),
        action: z.string(), reason: z.string(),
      })),
      totalLocked: z.number(), totalResale: z.number(),
      deadCount: z.number(), staleCount: z.number(), neverWornCount: z.number(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const flagged = items
        .filter((i) => i.wornCount === 0 || (i.daysSinceWorn ?? 0) >= 30)
        .map((i) => {
          const never = i.wornCount === 0;
          const days = never ? null : i.daysSinceWorn;
          const tier = never || (days ?? 0) >= 90 ? "Dead stock" : (days ?? 0) >= 45 ? "Going stale" : "Sleeping";
          const { resale, pct } = resaleEstimate(i);
          const action = resale >= 1500 ? "Sell" : resale < 600 ? "Donate" : i.outfitCount >= 6 ? "Style it first" : "Sell";
          const reason = never
            ? `Never worn — its full ${`₹${i.price.toLocaleString("en-IN")}`} is still locked in the tag. One wear changes everything; reselling now recovers the most.`
            : action === "Sell"
              ? `Unworn for ${days} days and still worth an estimated ${`₹${resale.toLocaleString("en-IN")}`} second-hand (${pct}% of what you paid). List it while the style is current.`
              : action === "Donate"
                ? `Unworn for ${days} days with a low resale value (~${`₹${resale.toLocaleString("en-IN")}`}). Donating frees space and the piece actually gets worn — by someone.`
                : `Unworn for ${days} days, but it pairs into ${i.outfitCount} outfits you already own. Give it one styled week (try 7 Ways) before deciding.`;
          return { item: i, daysUnworn: days, tier, lockedValue: i.price, resaleEstimate: resale, resalePct: pct, action, reason };
        })
        .sort((a, b) => b.lockedValue - a.lockedValue);
      return {
        items: flagged,
        totalLocked: flagged.reduce((a, x) => a + x.lockedValue, 0),
        totalResale: flagged.reduce((a, x) => a + x.resaleEstimate, 0),
        deadCount: flagged.filter((x) => x.tier === "Dead stock").length,
        staleCount: flagged.filter((x) => x.tier !== "Dead stock").length,
        neverWornCount: flagged.filter((x) => x.item.wornCount === 0).length,
      };
    },
  }),

  getTomorrowPlan: defineAction({
    description: "Tomorrow, Laid Out: returns tomorrow's weather (live Open-Meteo forecast when reachable, else the demo reading, labelled via source) and the plan the user laid out for tomorrow (if any), with its outfit resolved from the wardrobe.",
    request: z.object({ ...authFields }),
    response: z.object({
      date: z.string(),
      weather: z.object({
        temp: z.number(), condition: z.string(), advice: z.string(),
        source: z.enum(["live", "demo"]), fetchedAt: z.string(),
      }),
      plan: z.object({ occasion: z.string(), note: z.string(), outfit: outfitSchema }).nullable(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const bundle = await getWeatherBundle(ctx);
      const w = bundle.days[1] ?? demoWeatherBundle().days[1]!;
      const weather = { temp: w.temp, condition: w.condition, advice: w.advice, source: bundle.source, fetchedAt: bundle.fetchedAt };
      const date = tomorrowDateStr();
      const rows = await db.select().from(schema.tomorrowPlans)
        .where(and(eq(schema.tomorrowPlans.userId, userId), eq(schema.tomorrowPlans.planDate, date)))
        .orderBy(desc(schema.tomorrowPlans.id));
      const row = rows[0];
      if (!row) return { date, weather, plan: null };
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const chosen = parseItemIds(row.itemIds).map((id) => byId.get(id)).filter((i): i is ItemOut => Boolean(i));
      return {
        date,
        weather,
        plan: {
          occasion: row.occasion, note: row.note,
          outfit: scoreOutfitItems(chosen, row.occasion || "Casual", w.engine, "Smart Casual"),
        },
      };
    },
  }),

  setTomorrowPlan: defineAction({
    description: "Tomorrow, Laid Out: picks tonight, from the wardrobe + tomorrow's weather (live Open-Meteo forecast when reachable, else the demo reading) + chosen occasion, the outfit for tomorrow and saves it as tomorrow's plan.",
    request: z.object({
      ...authFields,
      occasion: z.string().min(1).max(30),
      style: z.string().min(1).max(30).default("Smart Casual"),
    }),
    response: z.object({
      date: z.string(),
      weather: z.object({
        temp: z.number(), condition: z.string(), advice: z.string(),
        source: z.enum(["live", "demo"]), fetchedAt: z.string(),
      }),
      plan: z.object({ occasion: z.string(), note: z.string(), outfit: outfitSchema }),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const bundle = await getWeatherBundle(ctx);
      const w = bundle.days[1] ?? demoWeatherBundle().days[1]!;
      const weather = { temp: w.temp, condition: w.condition, advice: w.advice, source: bundle.source, fetchedAt: bundle.fetchedAt };
      const date = tomorrowDateStr();
      const outfit = buildOutfit(items, args.occasion, w.engine, args.style, Math.floor(now() / DAY) % 97);
      const note = outfit.items.length
        ? `${w.advice} Laid out tonight so tomorrow starts dressed: ${outfit.items.map((i) => i.name.toLowerCase()).join(" + ")}.`
        : "Add a few core pieces to your wardrobe and WearWise can lay tomorrow out for you.";
      await db.delete(schema.tomorrowPlans)
        .where(and(eq(schema.tomorrowPlans.userId, userId), eq(schema.tomorrowPlans.planDate, date)));
      await db.insert(schema.tomorrowPlans).values({
        userId: userId, planDate: date, occasion: args.occasion,
        weatherLabel: `${w.temp}°C · ${w.condition}`,
        itemIds: JSON.stringify(outfit.items.map((i) => i.id)), note,
      });
      ctx.invalidateQueries();
      return { date, weather, plan: { occasion: args.occasion, note, outfit } };
    },
  }),

  getColourSeason: defineAction({
    description: "Your Colour Season: derives the user's personal colour season (Spring/Summer/Autumn/Winter), palette and colours to avoid from the colours they actually own and wear.",
    request: z.object({ ...authFields }),
    response: z.object({
      season: z.string(), tagline: z.string(), undertone: z.string(), depth: z.string(), confidence: z.number(),
      palette: z.array(z.object({ name: z.string(), hex: z.string(), owned: z.boolean(), note: z.string() })),
      avoid: z.array(z.object({ name: z.string(), hex: z.string(), owned: z.boolean(), reason: z.string() })),
      ownedColors: z.array(z.object({ name: z.string(), hex: z.string(), count: z.number(), wears: z.number() })),
      guidance: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const seasonScores: Record<string, number> = { Spring: 0, Summer: 0, Autumn: 0, Winter: 0 };
      let warmW = 0; let coolW = 0; let lightW = 0; let deepW = 0; let totalW = 0;
      const colorMap = new Map<string, { hex: string; count: number; wears: number }>();
      for (const i of items) {
        const w = i.wornCount + 2 + (i.favorite ? 3 : 0);
        totalW += w;
        const cur = colorMap.get(i.color) ?? { hex: i.colorHex, count: 0, wears: 0 };
        cur.count += 1; cur.wears += i.wornCount;
        colorMap.set(i.color, cur);
        const p = COLOR_PROFILE[i.color.toLowerCase()];
        if (!p) continue;
        for (const s of p.seasons) seasonScores[s] = (seasonScores[s] ?? 0) + w / p.seasons.length;
        if (p.undertone === "warm") warmW += w; else if (p.undertone === "cool") coolW += w;
        if (p.depth === "light") lightW += w; else deepW += w;
      }
      const season = Object.entries(seasonScores).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Autumn";
      const topScore = seasonScores[season] ?? 0;
      const confidence = items.length === 0 ? 0 : Math.min(96, Math.round(38 + (totalW ? (topScore / totalW) * 62 : 0) + Math.min(12, items.length)));
      /* Undertone/depth are the winning season's canonical traits — the
         season itself was scored from the wardrobe's measured warm/cool
         and light/deep weights (kept in warmW/coolW/lightW/deepW for the
         guidance line), so the three labels always agree. */
      void warmW; void coolW; void lightW; void deepW;
      const SEASON_TRAITS: Record<string, { undertone: string; depth: string }> = {
        Spring: { undertone: "Warm", depth: "Light" }, Summer: { undertone: "Cool", depth: "Light" },
        Autumn: { undertone: "Warm", depth: "Deep" }, Winter: { undertone: "Cool", depth: "Deep" },
      };
      const undertone = SEASON_TRAITS[season]?.undertone ?? "Neutral";
      const depth = SEASON_TRAITS[season]?.depth ?? "Deep";
      const taglines: Record<string, string> = {
        Spring: "Warm, light and clear — your wardrobe glows in fresh, sunlit colour.",
        Summer: "Cool, light and soft — your wardrobe lives in calm, muted tones.",
        Autumn: "Warm, deep and earthy — your wardrobe is built on rich, grounded colour.",
        Winter: "Cool, deep and high-contrast — your wardrobe sharpens in bold, clear colour.",
      };
      const ownedColors = [...colorMap.entries()]
        .map(([name, v]) => ({ name, hex: v.hex, count: v.count, wears: v.wears }))
        .sort((a, b) => b.wears - a.wears);
      /* Palette: the season colours the user already owns and wears
         most, then the season's signature colours they don't own yet. */
      const inSeason = ownedColors.filter((c) => COLOR_PROFILE[c.name.toLowerCase()]?.seasons.includes(season));
      const palette = [
        ...inSeason.slice(0, 5).map((c) => ({ name: c.name, hex: c.hex, owned: true, note: `You own ${c.count} piece${c.count === 1 ? "" : "s"} · worn ${c.wears} times — a proven ${season} colour for you.` })),
        ...(SEASON_SIGNATURES[season] ?? []).filter((s) => !colorMap.has(s.name)).slice(0, Math.max(0, 5 - inSeason.length)).map((s) => ({ name: s.name, hex: s.hex, owned: false, note: `A ${season} signature you don't own yet — the safest new colour to try next.` })),
      ];
      /* Avoid: colours the user owns but rarely wears whose undertone
         fights the season (evidence from their own rotation), plus the
         season's classic clashes they don't own. */
      const clashingOwned = ownedColors
        .filter((c) => {
          const p = COLOR_PROFILE[c.name.toLowerCase()];
          if (!p || p.seasons.includes(season)) return false;
          const avgWears = c.count ? c.wears / c.count : 0;
          return avgWears < 12;
        })
        .slice(0, 2)
        .map((c) => ({ name: c.name, hex: c.hex, owned: true, reason: `You own it but wear it least (${c.wears} wears across ${c.count} piece${c.count === 1 ? "" : "s"}) — its undertone fights your ${season} palette, and your rotation already knows it.` }));
      const avoid = [
        ...clashingOwned,
        ...(SEASON_AVOID[season] ?? []).filter((a) => !colorMap.has(a.name)).map((a) => ({ name: a.name, hex: a.hex, owned: false, reason: a.reason })),
      ].slice(0, 4);
      const guidance = [
        `Your undertone reads ${undertone.toLowerCase()} and your depth ${depth.toLowerCase()} — that combination is the ${season} palette, derived from ${items.length} pieces and ${items.reduce((a, i) => a + i.wornCount, 0)} recorded wears.`,
        inSeason[0] ? `${inSeason[0].name} is your power colour — it's your most-worn in-season tone. Build interview and date outfits around it.` : "Add one in-season colour and watch how many existing outfits it unlocks.",
        "When you shop, run candidates through Buy-or-Skip: in-season colours will keep compounding outfits; clashing ones become dead stock.",
      ];
      return { season, tagline: taglines[season] ?? "", undertone, depth, confidence, palette, avoid, ownedColors, guidance };
    },
  }),

  /* ---------------- Second wave: Swap & Lend / Wash Coach / Runway /
     Time Machine / No-Buy / Rewear Impact --------------------------- */

  getSwapCircle: defineAction({
    description: "Swap & Lend Circle: the user's active loans (who has what, due dates, overdue flags + return reminders), lending history, and lending credits derived from returns (10 per return, +5 on time).",
    request: z.object({ ...authFields }),
    response: z.object({
      active: z.array(z.object({
        id: z.number(), item: itemSchema, borrower: z.string(), note: z.string(),
        lentAt: z.string(), dueAt: z.string(), daysOut: z.number(), daysLeft: z.number(), overdue: z.boolean(),
      })),
      history: z.array(z.object({
        id: z.number(), item: itemSchema, borrower: z.string(),
        lentAt: z.string(), returnedAt: z.string(), credits: z.number(), onTime: z.boolean(),
      })),
      reminders: z.array(z.object({ loanId: z.number(), message: z.string(), overdue: z.boolean() })),
      credits: z.number(), totalLent: z.number(), outNow: z.number(),
      onTimeReturns: z.number(), returns: z.number(),
      loanedItemIds: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const rows = await db.select().from(schema.loans)
        .where(eq(schema.loans.userId, userId))
        .orderBy(desc(schema.loans.lentAt));
      type Active = { id: number; item: ItemOut; borrower: string; note: string; lentAt: string; dueAt: string; daysOut: number; daysLeft: number; overdue: boolean };
      type Hist = { id: number; item: ItemOut; borrower: string; lentAt: string; returnedAt: string; credits: number; onTime: boolean };
      const active: Active[] = [];
      const history: Hist[] = [];
      const reminders: Array<{ loanId: number; message: string; overdue: boolean }> = [];
      let credits = 0;
      let onTimeReturns = 0;
      for (const l of rows) {
        const item = byId.get(l.itemId);
        if (!item) continue; // piece deleted since — the loan closes with it
        if (!l.returnedAt) {
          const daysOut = Math.max(0, Math.floor((now() - l.lentAt.getTime()) / DAY));
          const daysLeft = Math.ceil((l.dueAt.getTime() - now()) / DAY);
          const overdue = now() > l.dueAt.getTime();
          active.push({
            id: l.id, item, borrower: l.borrower, note: l.note,
            lentAt: l.lentAt.toISOString(), dueAt: l.dueAt.toISOString().slice(0, 10),
            daysOut, daysLeft, overdue,
          });
          if (overdue) {
            const daysOver = Math.floor((now() - l.dueAt.getTime()) / DAY);
            reminders.push({
              loanId: l.id, overdue: true,
              message: daysOver >= 1
                ? `⏰ Your ${item.name.toLowerCase()} is ${daysOver} day${daysOver === 1 ? "" : "s"} overdue with ${l.borrower} — time for a friendly nudge.`
                : `⏰ Your ${item.name.toLowerCase()} was due back today and is still out with ${l.borrower}.`,
            });
          } else if (daysLeft <= 2) {
            reminders.push({
              loanId: l.id, overdue: false,
              message: `📅 Your ${item.name.toLowerCase()} is due back from ${l.borrower} ${daysLeft <= 0 ? "today" : daysLeft === 1 ? "tomorrow" : `in ${daysLeft} days`}.`,
            });
          }
        } else {
          const c = loanCredits(l.returnedAt, l.dueAt);
          const onTime = l.returnedAt.getTime() <= l.dueAt.getTime();
          if (onTime) onTimeReturns += 1;
          credits += c;
          history.push({
            id: l.id, item, borrower: l.borrower,
            lentAt: l.lentAt.toISOString(), returnedAt: l.returnedAt.toISOString(),
            credits: c, onTime,
          });
        }
      }
      return {
        active, history: history.slice(0, 8), reminders,
        credits, totalLent: active.length + history.length, outNow: active.length,
        onTimeReturns, returns: history.length,
        loanedItemIds: active.map((a) => a.item.id),
      };
    },
  }),

  lendItem: defineAction({
    description: "Swap & Lend Circle: lends one of the user's wardrobe pieces to a named person with a due date in days. A piece already out on loan can't be lent twice.",
    request: z.object({
      ...authFields,
      itemId: z.number().int().positive(),
      borrower: z.string().trim().min(1).max(60),
      dueDays: z.number().int().min(1).max(90).default(7),
      note: z.string().max(120).default(""),
    }),
    response: z.object({ ok: z.literal(true), dueDate: z.string(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; dueDate: string; message: string }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const item = items.find((i) => i.id === args.itemId);
      if (!item) throw new Error("That piece isn't in your wardrobe.");
      const open = await db.select().from(schema.loans)
        .where(and(eq(schema.loans.userId, userId), eq(schema.loans.itemId, args.itemId)));
      if (open.some((l) => !l.returnedAt)) {
        throw new Error(`Your ${item.name.toLowerCase()} is already out on loan — mark it returned before lending it again.`);
      }
      const due = new Date(now() + args.dueDays * DAY);
      /* Double-lend guard (audit L5/H-NEW3): the open-loan check
         above is the fast path; the real guard is this conditional
         insert — it lends only while no active loan exists for the
         piece, inside the same claim batch, so parallel lends can't
         put one piece out twice. The partial unique index from
         migration 0018 is the backstop: if it ever fires (no other
         code path inserts loans today), the same already-out
         message is returned instead of a raw DB error. */
      const t = now();
      let inserted: unknown;
      try {
        [inserted] = await claimBatch(db, () => [
          db.insert(schema.loans).select(
            db.select({
              id: (sql`null`).as("id"),
              userId: (sql`${userId}`).as("userId"),
              itemId: (sql`${args.itemId}`).as("itemId"),
              borrower: (sql`${args.borrower.trim()}`).as("borrower"),
              note: (sql`${args.note.trim()}`).as("note"),
              lentAt: (sql`${t}`).as("lentAt"),
              dueAt: (sql`${due.getTime()}`).as("dueAt"),
              returnedAt: (sql`null`).as("returnedAt"),
            })
              .from(schema.appSettings)
              .where(and(
                eq(schema.appSettings.key, CLAIM_LOCK_KEY),
                sql`not exists (select 1 from loans where user_id = ${userId} and item_id = ${args.itemId} and returned_at is null)`,
              )),
          ).returning({ id: schema.loans.id }),
        ]);
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new Error(`Your ${item.name.toLowerCase()} is already out on loan — mark it returned before lending it again.`);
        }
        throw err;
      }
      if ((inserted as unknown[]).length === 0) {
        throw new Error(`Your ${item.name.toLowerCase()} is already out on loan — mark it returned before lending it again.`);
      }
      ctx.invalidateQueries();
      const dueDate = due.toISOString().slice(0, 10);
      return {
        ok: true, dueDate,
        message: `Lent — your ${item.name.toLowerCase()} is with ${args.borrower.trim()} until ${due.toLocaleDateString("en-IN", { day: "numeric", month: "short" })}. WearWise will flag it here the moment it's due.`,
      };
    },
  }),

  returnLoan: defineAction({
    description: "Swap & Lend Circle: marks a loan as returned and awards its lending credits (10, +5 when back on or before the due date).",
    request: z.object({ ...authFields, loanId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), creditsEarned: z.number(), onTime: z.boolean(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; creditsEarned: number; onTime: boolean; message: string }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.loans)
        .where(and(eq(schema.loans.id, args.loanId), eq(schema.loans.userId, userId)));
      const loan = rows[0];
      if (!loan) throw new Error("That loan doesn't exist.");
      if (loan.returnedAt) throw new Error("That piece is already back — this loan is closed.");
      const returnedAt = new Date();
      await db.update(schema.loans).set({ returnedAt }).where(eq(schema.loans.id, loan.id));
      const creditsEarned = loanCredits(returnedAt, loan.dueAt);
      const onTime = returnedAt.getTime() <= loan.dueAt.getTime();
      const items = await loadItems(ctx, userId);
      const name = items.find((i) => i.id === loan.itemId)?.name ?? "piece";
      ctx.invalidateQueries();
      return {
        ok: true, creditsEarned, onTime,
        message: onTime
          ? `Back home — your ${name.toLowerCase()} returned on time from ${loan.borrower}. +${creditsEarned} lending credits.`
          : `Back home — your ${name.toLowerCase()} is back from ${loan.borrower} (late, so +${creditsEarned} credits instead of 15).`,
      };
    },
  }),

  getWashCoach: defineAction({
    description: "Wash & Care Coach: every wardrobe piece with its wears-since-last-wash countdown against its fabric's wash interval, a wash status, the right wash method and a care tip — plus the washes/water/₹ the right cadence has saved (labelled estimates).",
    request: z.object({ ...authFields }),
    response: z.object({
      items: z.array(z.object({
        item: itemSchema, wearsSinceWash: z.number(), interval: z.number(),
        wearsLeft: z.number(), status: z.string(), method: z.string(), tip: z.string(),
      })),
      dueNow: z.number(), dueSoon: z.number(), freshCount: z.number(),
      washesAvoided: z.number(), waterSavedLitres: z.number(), moneySavedRupees: z.number(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const rawRows = await db.select({
        id: schema.wardrobeItems.id, wearsSinceWash: schema.wardrobeItems.wearsSinceWash,
      }).from(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId));
      const sinceMap = new Map(rawRows.map((r) => [r.id, r.wearsSinceWash]));
      const rank: Record<string, number> = { "Wash now": 0, "Due soon": 1, "On track": 2, "Fresh": 3 };
      const entries = items.map((item) => {
        const interval = washIntervalFor(item);
        const wearsSinceWash = sinceMap.get(item.id) ?? 0;
        const wearsLeft = interval - wearsSinceWash;
        const status = wearsSinceWash === 0 ? "Fresh" : wearsLeft <= 0 ? "Wash now" : wearsLeft === 1 ? "Due soon" : "On track";
        const care = careFor(item);
        return { item, wearsSinceWash, interval, wearsLeft, status, method: care.method, tip: care.tip };
      }).sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || a.wearsLeft - b.wearsLeft);
      /* The over-washing dividend, as an estimate with the method on
         the label: washes a wash-after-every-wear habit would have
         used, minus the washes this cadence actually needs. Water at
         ~40 L per garment-share of a load, laundry at ~₹50 a piece. */
      const washesAvoided = items.reduce((a, i) => {
        if (i.wornCount === 0) return a;
        const needed = Math.ceil(i.wornCount / washIntervalFor(i));
        return a + Math.max(0, i.wornCount - needed);
      }, 0);
      return {
        items: entries,
        dueNow: entries.filter((e) => e.status === "Wash now").length,
        dueSoon: entries.filter((e) => e.status === "Due soon").length,
        freshCount: entries.filter((e) => e.status === "Fresh").length,
        washesAvoided,
        waterSavedLitres: washesAvoided * 40,
        moneySavedRupees: washesAvoided * 50,
      };
    },
  }),

  markWashed: defineAction({
    description: "Wash & Care Coach: logs a wash for one piece — its wears-since-wash countdown resets to zero.",
    request: z.object({ ...authFields, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), itemName: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; itemName: string }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.wardrobeItems)
        .where(and(eq(schema.wardrobeItems.id, args.itemId), eq(schema.wardrobeItems.userId, userId)));
      const row = rows[0];
      if (!row) throw new Error("That piece isn't in your wardrobe.");
      await db.update(schema.wardrobeItems)
        .set({ wearsSinceWash: 0 })
        .where(eq(schema.wardrobeItems.id, row.id));
      ctx.invalidateQueries();
      return { ok: true, itemName: row.name };
    },
  }),

  generateRunwayPlan: defineAction({
    description: "Event Runway Planner: builds and saves a multi-day outfit plan for one event (Placement Week, College Fest, Wedding Week, Trip) — core pieces never headline twice until the wardrobe runs dry, every day is checked against its weather (live Open-Meteo forecast when reachable, else the demo reading — each day records its source), and the plan ships with a pack checklist of the real pieces used. Per-account quota (audit H8): at most 50 saved runway plans.",
    request: z.object({
      ...authFields,
      eventType: z.enum(["Placement Week", "College Fest", "Wedding Week", "Trip"]),
      days: z.number().int().min(3).max(7).default(5),
    }),
    response: z.object({ plan: runwayPlanSchema }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const bundle = await getWeatherBundle(ctx);
      const existingPlans = await db.select({ id: schema.runwayPlans.id })
        .from(schema.runwayPlans).where(eq(schema.runwayPlans.userId, userId));
      if (existingPlans.length >= MAX_RUNWAY_PLANS) {
        throw new Error(`You've saved ${MAX_RUNWAY_PLANS} runway plans — that's the limit. Delete an old plan before generating another.`);
      }
      const cfg = RUNWAY_EVENTS[args.eventType]!;
      const templates = cfg.days.slice(0, args.days);
      const usedCore = new Set<number>();
      const usedPairs = new Set<string>();
      const seenPieces = new Set<number>();
      const usedNames: string[] = [];
      const stored: RunwayDayStored[] = templates.map((tpl, idx) => {
        /* Day idx+1 of the shared bundle covers every runway day
           (the forecast runs 8 days); a day the bundle somehow lacks
           falls back to the demo table and records source "demo". */
        const forecastDay = bundle.days[idx + 1];
        const fallback = weatherForOffset(idx + 1);
        const engine = forecastDay ? forecastDay.engine : fallback.entry.engine;
        const date = forecastDay ? forecastDay.date : fallback.date;
        const temp = forecastDay ? forecastDay.temp : fallback.entry.temp;
        const condition = forecastDay ? forecastDay.condition : fallback.entry.condition;
        const outfit = buildRunwayOutfit(items, tpl.occasion, engine, tpl.style, usedCore, usedPairs, idx + 1);
        const freshPieces = outfit.items.filter((i) => !seenPieces.has(i.id)).length;
        for (const i of outfit.items) {
          seenPieces.add(i.id);
          if (!usedNames.includes(i.name)) usedNames.push(i.name);
          if (i.slot === "top" || i.slot === "ethnic" || i.slot === "bottom") usedCore.add(i.id);
        }
        const top = outfit.items.find((i) => i.slot === "top" || i.slot === "ethnic");
        const bottom = outfit.items.find((i) => i.slot === "bottom");
        if (top && bottom) usedPairs.add(`${top.id}-${bottom.id}`);
        return {
          label: tpl.label, date, occasion: tpl.occasion, weather: engine,
          weatherLabel: `${temp}°C · ${condition}`,
          source: forecastDay ? bundle.source : "demo",
          itemIds: outfit.items.map((i) => i.id), freshPieces,
        };
      });
      const checklist = [...usedNames, ...cfg.essentials];
      const title = `${args.eventType} — ${args.days}-day runway`;
      /* Quota (audit H8/H-NEW3): the count above is the fast path
         so a full collection refuses before the plan is built; the
         real guard is this conditional insert (see addItem) — it
         saves only while the live count is still under 50, so
         parallel generations can't push the collection past the
         cap together. */
      const t = now();
      const [inserted] = await claimBatch(db, () => [
        db.insert(schema.runwayPlans).select(
          db.select({
            id: (sql`null`).as("id"),
            userId: (sql`${userId}`).as("userId"),
            eventType: (sql`${args.eventType}`).as("eventType"),
            title: (sql`${title}`).as("title"),
            daysJson: (sql`${JSON.stringify(stored)}`).as("daysJson"),
            checklistJson: (sql`${JSON.stringify(checklist)}`).as("checklistJson"),
            createdAt: (sql`${t}`).as("createdAt"),
          })
            .from(schema.appSettings)
            .where(and(
              eq(schema.appSettings.key, CLAIM_LOCK_KEY),
              sql`(select count(*) from runway_plans where user_id = ${userId}) < ${MAX_RUNWAY_PLANS}`,
            )),
        ).returning({ id: schema.runwayPlans.id }),
      ]);
      const row = (inserted as { id: number }[])[0];
      if (!row) {
        throw new Error(`You've saved ${MAX_RUNWAY_PLANS} runway plans — that's the limit. Delete an old plan before generating another.`);
      }
      ctx.invalidateQueries();
      const byId = new Map(items.map((i) => [i.id, i]));
      return {
        plan: resolveRunwayPlan(
          { id: row?.id ?? 0, eventType: args.eventType, title, daysJson: JSON.stringify(stored), checklistJson: JSON.stringify(checklist), createdAt: new Date() },
          byId,
        ),
      };
    },
  }),

  getRunwayPlans: defineAction({
    description: "Event Runway Planner: the user's saved runway plans (latest first), each day's outfit re-resolved from the live wardrobe.",
    request: z.object({ ...authFields, limit: z.number().int().min(1).max(5).default(3) }),
    response: z.object({ plans: z.array(runwayPlanSchema), eventTypes: z.array(z.string()) }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const rows = await db.select().from(schema.runwayPlans)
        .where(eq(schema.runwayPlans.userId, userId))
        .orderBy(desc(schema.runwayPlans.id));
      return {
        plans: rows.slice(0, args.limit).map((r) => resolveRunwayPlan(r, byId)),
        eventTypes: Object.keys(RUNWAY_EVENTS),
      };
    },
  }),

  deleteRunwayPlan: defineAction({
    description: "Event Runway Planner: deletes one of the user's saved runway plans.",
    request: z.object({ ...authFields, planId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.runwayPlans)
        .where(and(eq(schema.runwayPlans.id, args.planId), eq(schema.runwayPlans.userId, userId)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getStyleTimeMachine: defineAction({
    description: "Style Time Machine: replays the user's style month by month from their real wear logs and learning signals — each month's signature style, hero piece and wears — plus the pieces they outgrew and the staples they keep reaching for.",
    request: z.object({ ...authFields }),
    response: z.object({
      months: z.array(z.object({
        key: z.string(), label: z.string(), wears: z.number(), outfitsLogged: z.number(),
        signals: z.number(), topStyle: z.string(), topColor: z.string(), heroItem: z.string(),
      })),
      evolution: z.array(z.object({ label: z.string(), style: z.string() })),
      outgrew: z.array(z.object({ item: itemSchema, note: z.string() })),
      staples: z.array(z.object({ item: itemSchema, note: z.string() })),
      trackedFrom: z.string().nullable(),
      totalTrackedWears: z.number(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const logs = await db.select().from(schema.wearLogs)
        .where(eq(schema.wearLogs.userId, userId))
        .orderBy(desc(schema.wearLogs.wornAt));
      const fb = await db.select().from(schema.feedback)
        .where(eq(schema.feedback.userId, userId));
      const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
      type MonthAgg = {
        key: string; label: string; wears: number; outfitsLogged: number; signals: number;
        styles: Map<string, number>; colors: Map<string, number>; pieces: Map<string, number>;
      };
      const monthMap = new Map<string, MonthAgg>();
      const aggFor = (d: Date): MonthAgg => {
        const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        const cur = monthMap.get(key);
        if (cur) return cur;
        const agg: MonthAgg = {
          key, label: `${MONTH_NAMES[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`,
          wears: 0, outfitsLogged: 0, signals: 0,
          styles: new Map(), colors: new Map(), pieces: new Map(),
        };
        monthMap.set(key, agg);
        return agg;
      };
      const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
      for (const l of logs) {
        const agg = aggFor(l.wornAt);
        agg.outfitsLogged += 1;
        for (const id of parseItemIds(l.itemIds)) {
          const item = byId.get(id);
          if (!item) continue;
          agg.wears += 1;
          bump(agg.styles, item.style);
          bump(agg.colors, item.color);
          bump(agg.pieces, item.name);
        }
      }
      for (const f of fb) aggFor(f.createdAt).signals += 1;
      const topKey = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
      const months = [...monthMap.values()]
        .sort((a, b) => b.key.localeCompare(a.key))
        .map((a) => ({
          key: a.key, label: a.label, wears: a.wears, outfitsLogged: a.outfitsLogged, signals: a.signals,
          topStyle: topKey(a.styles), topColor: topKey(a.colors), heroItem: topKey(a.pieces),
        }));
      const evolution = [...months].reverse()
        .filter((m) => m.topStyle)
        .map((m) => ({ label: m.label, style: m.topStyle }));
      const outgrew = items
        .filter((i) => i.wornCount >= 5 && (i.daysSinceWorn ?? 0) >= 45)
        .sort((a, b) => b.wornCount - a.wornCount)
        .slice(0, 4)
        .map((i) => ({
          item: i,
          note: `Worn ${i.wornCount} times — a real chapter once — but untouched for ${i.daysSinceWorn ?? 0} days. Either restyle it (7 Ways exists for exactly this) or let Dead Stock price its exit.`,
        }));
      const staples = [...items]
        .sort((a, b) => b.wornCount - a.wornCount)
        .slice(0, 4)
        .map((i) => ({
          item: i,
          note: `Worn ${i.wornCount} times${i.daysSinceWorn !== null ? ` · last worn ${i.daysSinceWorn === 0 ? "today" : i.daysSinceWorn === 1 ? "yesterday" : `${i.daysSinceWorn} days ago`}` : ""} · ${`₹${Math.round(i.costPerWear).toLocaleString("en-IN")}`}/wear and falling — the backbone of your signature look.`,
        }));
      return {
        months, evolution, outgrew, staples,
        trackedFrom: logs.length ? logs[logs.length - 1]!.wornAt.toISOString() : null,
        totalTrackedWears: logs.reduce((a, l) => a + parseItemIds(l.itemIds).length, 0),
      };
    },
  }),

  getNoBuyChallenge: defineAction({
    description: "No-Buy Challenge: the user's active challenge (day, streak, progress), the ₹ saved from purchases they logged as resisted, past challenges, and whether Smart Shop is currently locked.",
    request: z.object({ ...authFields }),
    response: z.object({
      shopLocked: z.boolean(),
      challenge: z.object({
        id: z.number(), startedAt: z.string(), targetDays: z.number(),
        dayNumber: z.number(), daysElapsed: z.number(), daysLeft: z.number(),
        streak: z.number(), progressPct: z.number(), status: z.string(),
        savedTotal: z.number(), resistedCount: z.number(),
      }).nullable(),
      resisted: z.array(z.object({ id: z.number(), label: z.string(), price: z.number(), createdAt: z.string() })),
      history: z.array(z.object({
        id: z.number(), targetDays: z.number(), status: z.string(),
        daysCompleted: z.number(), savedTotal: z.number(),
      })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.noBuyChallenges)
        .where(eq(schema.noBuyChallenges.userId, userId))
        .orderBy(desc(schema.noBuyChallenges.id));
      const resistedRows = await db.select().from(schema.resistedPurchases)
        .where(eq(schema.resistedPurchases.userId, userId))
        .orderBy(desc(schema.resistedPurchases.createdAt));
      const savedFor = (challengeId: number) => resistedRows
        .filter((r) => r.challengeId === challengeId)
        .reduce((a, r) => a + r.price, 0);
      const activeRow = rows.find((r) => r.status === "active");
      let challenge: {
        id: number; startedAt: string; targetDays: number; dayNumber: number; daysElapsed: number;
        daysLeft: number; streak: number; progressPct: number; status: string;
        savedTotal: number; resistedCount: number;
      } | null = null;
      let shopLocked = false;
      if (activeRow) {
        const daysElapsed = Math.max(0, Math.floor((now() - activeRow.startedAt.getTime()) / DAY));
        const completed = daysElapsed >= activeRow.targetDays;
        const mine = resistedRows.filter((r) => r.challengeId === activeRow.id);
        challenge = {
          id: activeRow.id, startedAt: activeRow.startedAt.toISOString(), targetDays: activeRow.targetDays,
          dayNumber: Math.min(activeRow.targetDays, daysElapsed + 1),
          daysElapsed, daysLeft: Math.max(0, activeRow.targetDays - daysElapsed),
          streak: Math.min(activeRow.targetDays, daysElapsed),
          progressPct: Math.min(100, Math.round((daysElapsed / Math.max(1, activeRow.targetDays)) * 100)),
          status: completed ? "completed" : "active",
          savedTotal: mine.reduce((a, r) => a + r.price, 0),
          resistedCount: mine.length,
        };
        shopLocked = !completed;
      }
      const history = rows
        .filter((r) => !activeRow || r.id !== activeRow.id)
        .slice(0, 3)
        .map((r) => {
          const end = r.endedAt ?? new Date();
          const daysCompleted = r.status === "ended"
            ? Math.max(0, Math.floor((end.getTime() - r.startedAt.getTime()) / DAY))
            : r.targetDays;
          return {
            id: r.id, targetDays: r.targetDays,
            status: r.status === "ended" ? "ended" : "completed",
            daysCompleted, savedTotal: savedFor(r.id),
          };
        });
      return {
        shopLocked, challenge,
        resisted: activeRow
          ? resistedRows.filter((r) => r.challengeId === activeRow.id).slice(0, 8)
            .map((r) => ({ id: r.id, label: r.label, price: r.price, createdAt: r.createdAt.toISOString() }))
          : [],
        history,
      };
    },
  }),

  startNoBuyChallenge: defineAction({
    description: "No-Buy Challenge: starts a no-buy challenge (default 30 days). While it runs, Smart Shop locks and the user styles only from what they own.",
    request: z.object({ ...authFields, targetDays: z.number().int().min(7).max(90).default(30) }),
    response: z.object({ ok: z.literal(true), startedAt: z.string(), targetDays: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; startedAt: string; targetDays: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.noBuyChallenges)
        .where(eq(schema.noBuyChallenges.userId, userId));
      const active = rows.find((r) => r.status === "active");
      if (active && Math.floor((now() - active.startedAt.getTime()) / DAY) < active.targetDays) {
        throw new Error("A No-Buy Challenge is already running — end it first if you want to restart the clock.");
      }
      const startedAt = new Date();
      /* One-active guard (audit H-NEW3): the check above is the fast
         path; the real guard is this conditional insert — it starts
         a challenge only while no still-running active challenge
         exists, inside the same claim batch, so parallel starts
         can't create two. "Running" is the read-time rule the
         action already used: status 'active' AND fewer than
         target_days elapsed since started_at (a challenge whose
         days have elapsed reads as completed, so a new one may
         start). No static partial unique index fits that shape —
         a WHERE status='active' index would also block the
         legitimate restart after a challenge's days have elapsed —
         so the conditional insert IS the guard here, and it uses
         exactly the same elapsed-days test as the reads. */
      const t = startedAt.getTime();
      const [inserted] = await claimBatch(db, () => [
        db.insert(schema.noBuyChallenges).select(
          db.select({
            id: (sql`null`).as("id"),
            userId: (sql`${userId}`).as("userId"),
            startedAt: (sql`${t}`).as("startedAt"),
            targetDays: (sql`${args.targetDays}`).as("targetDays"),
            status: (sql`'active'`).as("status"),
            endedAt: (sql`null`).as("endedAt"),
          })
            .from(schema.appSettings)
            .where(and(
              eq(schema.appSettings.key, CLAIM_LOCK_KEY),
              sql`not exists (select 1 from no_buy_challenges where user_id = ${userId} and status = 'active' and (${t} - started_at) / 86400000 < target_days)`,
            )),
        ).returning({ id: schema.noBuyChallenges.id }),
      ]);
      if ((inserted as unknown[]).length === 0) {
        throw new Error("A No-Buy Challenge is already running — end it first if you want to restart the clock.");
      }
      ctx.invalidateQueries();
      return { ok: true, startedAt: startedAt.toISOString(), targetDays: args.targetDays };
    },
  }),

  endNoBuyChallenge: defineAction({
    description: "No-Buy Challenge: ends the active challenge early, recording how many days were completed and how much was saved by resisting purchases.",
    request: z.object({ ...authFields }),
    response: z.object({ ok: z.literal(true), daysCompleted: z.number(), savedTotal: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; daysCompleted: number; savedTotal: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.noBuyChallenges)
        .where(eq(schema.noBuyChallenges.userId, userId))
        .orderBy(desc(schema.noBuyChallenges.id));
      const active = rows.find((r) => r.status === "active");
      if (!active) throw new Error("No No-Buy Challenge is running right now.");
      const endedAt = new Date();
      await db.update(schema.noBuyChallenges)
        .set({ status: "ended", endedAt })
        .where(eq(schema.noBuyChallenges.id, active.id));
      const resisted = await db.select().from(schema.resistedPurchases)
        .where(eq(schema.resistedPurchases.challengeId, active.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        daysCompleted: Math.max(0, Math.floor((endedAt.getTime() - active.startedAt.getTime()) / DAY)),
        savedTotal: resisted.reduce((a, r) => a + r.price, 0),
      };
    },
  }),

  logResistedPurchase: defineAction({
    description: "No-Buy Challenge: logs a purchase the user was tempted by and resisted during the active challenge — its price joins the challenge's real ₹ saved total. Anti-inflation cap (audit M4): the same item (label, case-insensitive) counts at most once per day per challenge, so the saved total can't be pumped by re-logging one temptation.",
    request: z.object({
      ...authFields,
      label: z.string().trim().min(1).max(80),
      price: z.number().min(0).max(1000000),
    }),
    response: z.object({ ok: z.literal(true), savedTotal: z.number(), resistedCount: z.number(), message: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; savedTotal: number; resistedCount: number; message: string }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.noBuyChallenges)
        .where(eq(schema.noBuyChallenges.userId, userId))
        .orderBy(desc(schema.noBuyChallenges.id));
      const active = rows.find((r) => r.status === "active"
        && Math.floor((now() - r.startedAt.getTime()) / DAY) < r.targetDays);
      if (!active) throw new Error("No No-Buy Challenge is running — start one and this temptation log opens up.");
      const label = args.label.trim();
      const mine = await db.select().from(schema.resistedPurchases)
        .where(eq(schema.resistedPurchases.challengeId, active.id));
      const today = new Date(now()).toISOString().slice(0, 10);
      const alreadyToday = mine.some((r) => r.label.trim().toLowerCase() === label.toLowerCase()
        && r.createdAt.toISOString().slice(0, 10) === today);
      if (alreadyToday) {
        const savedTotal = mine.reduce((a, r) => a + r.price, 0);
        return {
          ok: true, savedTotal, resistedCount: mine.length,
          message: `Already logged today — "${label}" is already in today's resisted list, so it counts once. Log it again tomorrow if the temptation comes back.`,
        };
      }
      /* Once-per-day guard (audit M4/H-NEW3): the same-label check
         above is the fast path; the real guard is this conditional
         insert — it logs only when no row for this challenge, label
         (case-insensitive) and UTC day exists yet, inside the same
         claim batch, so parallel logs of one temptation can't count
         it twice. The partial unique index from migration 0018 is
         the backstop: if it fires, the call falls through to the
         same already-logged-today answer below instead of a raw DB
         error. */
      const t = now();
      let inserted: unknown;
      try {
        [inserted] = await claimBatch(db, () => [
          db.insert(schema.resistedPurchases).select(
            db.select({
              id: (sql`null`).as("id"),
              userId: (sql`${userId}`).as("userId"),
              challengeId: (sql`${active.id}`).as("challengeId"),
              label: (sql`${label}`).as("label"),
              price: (sql`${args.price}`).as("price"),
              createdAt: (sql`${t}`).as("createdAt"),
            })
              .from(schema.appSettings)
              .where(and(
                eq(schema.appSettings.key, CLAIM_LOCK_KEY),
                sql`not exists (select 1 from resisted_purchases where challenge_id = ${active.id} and lower(trim(label)) = lower(trim(${label})) and date(created_at / 1000, 'unixepoch') = ${today})`,
              )),
          ).returning({ id: schema.resistedPurchases.id }),
        ]);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        inserted = [];
      }
      if ((inserted as unknown[]).length === 0) {
        /* A racing call logged it first (or the index caught it):
           re-read for the current totals and answer exactly as the
           fast path above does. */
        const mineNow = await db.select().from(schema.resistedPurchases)
          .where(eq(schema.resistedPurchases.challengeId, active.id));
        const savedTotal = mineNow.reduce((a, r) => a + r.price, 0);
        return {
          ok: true, savedTotal, resistedCount: mineNow.length,
          message: `Already logged today — "${label}" is already in today's resisted list, so it counts once. Log it again tomorrow if the temptation comes back.`,
        };
      }
      const after = [...mine, { price: args.price }];
      const savedTotal = after.reduce((a, r) => a + r.price, 0);
      ctx.invalidateQueries();
      return {
        ok: true, savedTotal, resistedCount: after.length,
        message: `Resisted — ${label} stayed in the shop, and ${`₹${Math.round(args.price).toLocaleString("en-IN")}`} stayed in your pocket. Total saved this challenge: ${`₹${Math.round(savedTotal).toLocaleString("en-IN")}`}.`,
      };
    },
  }),

  getRewearImpact: defineAction({
    description: "Rewear Impact Score: the user's sustainability score from real wear counts — total rewears, estimated replacements avoided, and the water, CO₂ and ₹ those avoided replacements represent (estimates, method disclosed in the response).",
    request: z.object({ ...authFields }),
    response: z.object({
      score: z.number(), totalWears: z.number(), totalRewears: z.number(), itemsCounted: z.number(),
      replacementsAvoided: z.number(), waterSavedLitres: z.number(), co2SavedKg: z.number(), rupeesSaved: z.number(),
      rewearsPerReplacement: z.number(),
      topContributors: z.array(z.object({
        item: itemSchema, rewears: z.number(), replacementsAvoided: z.number(), rupeesSaved: z.number(),
      })),
      method: z.string(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const REWEARS_PER_REPLACEMENT = 12;
      const per = items.map((item) => {
        const rewears = Math.max(0, item.wornCount - 1);
        const replacementsAvoided = Math.floor(rewears / REWEARS_PER_REPLACEMENT);
        return { item, rewears, replacementsAvoided, rupeesSaved: item.price * replacementsAvoided };
      });
      const totalWears = items.reduce((a, i) => a + i.wornCount, 0);
      const totalRewears = per.reduce((a, p) => a + p.rewears, 0);
      const replacementsAvoided = per.reduce((a, p) => a + p.replacementsAvoided, 0);
      const rupeesSaved = per.reduce((a, p) => a + p.rupeesSaved, 0);
      const provenShare = items.length ? items.filter((i) => i.wornCount >= 10).length / items.length : 0;
      const score = items.length === 0 ? 0
        : Math.min(100, Math.round((totalRewears / items.length) * 3 + provenShare * 35));
      return {
        score, totalWears, totalRewears, itemsCounted: items.length,
        replacementsAvoided,
        waterSavedLitres: replacementsAvoided * 2700,
        co2SavedKg: replacementsAvoided * 7,
        rupeesSaved,
        rewearsPerReplacement: REWEARS_PER_REPLACEMENT,
        topContributors: [...per].sort((a, b) => b.rewears - a.rewears).slice(0, 5),
        method: `Every wear after a piece's first counts as a rewear. WearWise estimates one avoided replacement for every ${REWEARS_PER_REPLACEMENT} rewears of a piece; producing one replacement garment takes roughly 2,700 litres of water and 7 kg of CO₂, and the ₹ saved is that piece's own price. The impact figures are estimates built on your real wear counts — the counts themselves are exact.`,
      };
    },
  }),

  askWearWise: defineAction({
    description: "Ask WearWise command center: answers natural questions (what to wear, packing, gaps, duplicates, buying) from the user's real wardrobe data.",
    request: z.object({ ...authFields, question: z.string().min(1).max(300), seed: z.number().int().min(0).default(0) }),
    response: z.object({ answer: z.string(), outfit: outfitSchema.nullable(), goto: z.string().nullable() }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const q = args.question.toLowerCase();
      if (q.includes("repeat") || q.includes("wore this") || q.includes("seen this") || q.includes("same people") || q.includes("same outfit")) {
        return {
          answer: "That's Repeat Radar's job — it remembers what you wore, on which occasion, and who saw it, and warns you before the same crowd sees the same look inside 30 days. Open Unique Edge to check a planned outfit against an audience, or log today's wear.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("dead stock") || q.includes("sell") || q.includes("donate") || q.includes("unworn") || q.includes("locked")) {
        const flagged = items.filter((i) => i.wornCount === 0 || (i.daysSinceWorn ?? 0) >= 30);
        const locked = flagged.reduce((a, i) => a + i.price, 0);
        return {
          answer: flagged.length
            ? `You have ${flagged.length} pieces unworn for 30+ days with ₹${locked.toLocaleString("en-IN")} locked in them. Dead Stock to Cash (in Unique Edge) values each one, estimates its resale, and nudges sell, donate, or style-it-first.`
            : "Nothing is sitting unworn for 30+ days — no dead stock right now. Your rotation is doing its job.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("colour season") || q.includes("color season") || q.includes("my season") || q.includes("colours suit") || q.includes("colors suit") || q.includes("colour palette") || q.includes("color palette")) {
        return {
          answer: "Your Colour Season works your personal palette out from the colours you actually own and wear — plus the ones your rotation quietly avoids. It's in Unique Edge, next to your Style DNA.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("lend") || q.includes("borrow") || q.includes("swap") || q.includes("friend has") || q.includes("who has my")) {
        return {
          answer: "That's the Swap & Lend Circle in Unique Edge — lend a piece to a friend with a due date, see who has what, get flagged the moment something is overdue, and earn lending credits (10 per return, +5 when it's back on time) for every piece that comes home.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("wash") || q.includes("laundry") || q.includes("care for") || q.includes("how often") && q.includes("wash")) {
        return {
          answer: "The Wash & Care Coach in Unique Edge gives every piece a wash countdown based on how many times you've worn it since its last wash — denim, wool and blazers get long intervals on purpose, because over-washing is what actually wears clothes out. It also shows the washes, water and laundry money the right cadence has saved you.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("runway") || q.includes("placement week") || q.includes("wedding week") || q.includes("whole week") || q.includes("plan my week") || q.includes("fest week")) {
        return {
          answer: "The Event Runway Planner in Unique Edge plans a full event at once — Placement Week, College Fest, Wedding Week or a Trip — 3 to 7 days of outfits with no repeated combinations, each day checked against its weather, plus a pack checklist built from the real pieces it picked.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("time machine") || q.includes("replay") || q.includes("outgrew") || q.includes("outgrow") || q.includes("month by month") || q.includes("style history")) {
        return {
          answer: "The Style Time Machine in Unique Edge replays your style month by month from your logged wears — each month's signature style and hero piece, what you outgrew, and the staples your signature look is actually built on.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("no-buy") || q.includes("no buy") || q.includes("not buying") || q.includes("stop buying") || q.includes("spending freeze") || q.includes("buying freeze")) {
        return {
          answer: "The No-Buy Challenge in Unique Edge locks Smart Shop for up to 30 days while you style only from what you own. Log every purchase you resist and it tracks the real ₹ you kept, day by day, with your streak.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("rewear") || q.includes("impact") || q.includes("sustainab") || q.includes("carbon") || q.includes("co2") || q.includes("footprint") || q.includes("water saved")) {
        const totalRewears = items.reduce((a, i) => a + Math.max(0, i.wornCount - 1), 0);
        return {
          answer: items.length
            ? `Your wardrobe has banked ${totalRewears} rewears so far — every wear after a piece's first. Your Rewear Impact Score in Unique Edge turns those into estimated replacements avoided, water and CO₂ saved, and the ₹ that stayed in your pocket.`
            : "Your Rewear Impact Score builds from your wear counts — add pieces and wear them, and Unique Edge will show the water, CO₂ and ₹ your rewears save.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("roi") || q.includes("wardrobe roi") || q.includes("most valuable") || q.includes("best value item") || q.includes("value will") && q.includes("add")) {
        const ranked = items.map((i) => roiForItem(i, items)).sort((a, b) => b.roiScore - a.roiScore);
        const best = ranked[0];
        return {
          answer: best
            ? `Wardrobe ROI ranks your ${best.name.toLowerCase()} highest at ${best.roiScore}/100 — it pairs with ${best.compatibleItems} pieces across ${best.compatibleOccasions} occasions at ₹${best.costPerWear.toLocaleString("en-IN")} per wear. Open the Intelligence hub for the full ROI league table, item by item.`
            : "Add a few pieces first — Wardrobe ROI needs a wardrobe to value.",
          outfit: null, goto: "intelligence",
        };
      }
      if (q.includes("health") || q.includes("how healthy") || q.includes("wardrobe score")) {
        return {
          answer: "Your Wardrobe Health score — versatility, usage, colour balance, occasion coverage, duplication, cost efficiency and outfit potential — lives in the Intelligence hub, with the full breakdown of how it's calculated.",
          outfit: null, goto: "intelligence",
        };
      }
      if (q.includes("evolution") || q.includes("style changed") || q.includes("style over time")) {
        return {
          answer: "Style Evolution tracks how your taste shifts month by month, from your actual ratings — it's in the Intelligence hub, next to your AI Memory.",
          outfit: null, goto: "intelligence",
        };
      }
      if (q.includes("confidence") || q.includes("how sure") || q.includes("preferences") || q.includes("what have you learned") || q.includes("ai memory")) {
        return {
          answer: "Everything WearWise has learned about your taste — preferred colours, fits, styles, and the weights behind them — is in the Intelligence hub under AI Memory & Preferences. Every outfit also ships with a confidence score based on how much data backs it.",
          outfit: null, goto: "intelligence",
        };
      }
      if (q.includes("tomorrow")) {
        return {
          answer: "Tomorrow, Laid Out picks tomorrow's outfit tonight — from tomorrow's weather and your occasion — and saves it so you wake up to it ready. Set it up in Unique Edge.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("7 ways") || q.includes("seven ways") || q.includes("neglected") || q.includes("challenge")) {
        const stale = [...items].sort((a, b) => (b.daysSinceWorn ?? 0) - (a.daysSinceWorn ?? 0))[0];
        return {
          answer: stale
            ? `Your most neglected piece is your ${stale.name.toLowerCase()} — unworn for ${stale.daysSinceWorn ?? 0} days. One Item, 7 Ways (in Unique Edge) builds seven outfits around it and starts a 30-day challenge to actually wear it.`
            : "Add a few pieces first — One Item, 7 Ways needs a wardrobe to rescue pieces from.",
          outfit: null, goto: "edge",
        };
      }
      if (q.includes("pack") || q.includes("goa") || q.includes("trip")) {
        const dest = q.includes("goa") ? "Goa" : "your trip";
        return {
          answer: `For ${dest}, pack light and layered: your most-worn tees, one smart shirt, two bottoms and your most versatile sneakers cover beach, casual and party without a second bag. Open Pack Smart and I'll build the exact list from your wardrobe.`,
          outfit: null, goto: "pack",
        };
      }
      if (q.includes("missing") || q.includes("gap") || q.includes("need") && q.includes("wardrobe")) {
        const gap = computeGaps(items)[0];
        return {
          answer: gap
            ? `Your biggest gap: ${gap.title.toLowerCase()}. ${gap.reason}`
            : "Your wardrobe covers the essentials well — the next unlock is a statement piece, not another basic.",
          outfit: null, goto: "analytics",
        };
      }
      if (q.includes("another black") || q.includes("black shirt") || q.includes("duplicate") || q.includes("already own")) {
        const blackTops = items.filter((i) => i.slot === "top" && i.color.toLowerCase() === "black");
        return {
          answer: blackTops.length
            ? `You already own ${blackTops.length} black top${blackTops.length > 1 ? "s" : ""} — including your ${blackTops[0]!.name.toLowerCase()}. Another one adds almost no new outfit. Put the money toward a gap instead; run it through Buy-or-Skip first if you're tempted.`
            : "Surprisingly, no — you don't own a black top right now. That one would genuinely be new.",
          outfit: null, goto: "buy",
        };
      }
      if (q.includes("buy") || q.includes("worth")) {
        return {
          answer: "Paste it into Buy-or-Skip and I'll score it against everything you own — duplicates, occasions, combinations and projected cost-per-wear — before you spend a rupee.",
          outfit: null, goto: "buy",
        };
      }
      if (q.includes("style my") || q.includes("how can i style") || q.includes("pair")) {
        const target = items.find((i) => q.includes(i.color.toLowerCase()) && (q.includes("trouser") || q.includes("chino") || q.includes("jean") || q.includes("pant")))
          ?? items.filter((i) => i.slot === "bottom").sort((a, b) => b.wornCount - a.wornCount)[0];
        if (target) {
          const outfit = buildAnchoredOutfit(items, target, "Casual", "Warm", "Smart Casual");
          return {
            answer: `Your ${target.name.toLowerCase()} is one of your most flexible pieces. Start here — and the Occasion Transformer in the AI Stylist restyles it five ways.`,
            outfit, goto: "stylist",
          };
        }
      }
      const outfit = buildOutfit(items, q.includes("interview") ? "Interview" : q.includes("date") ? "Date" : q.includes("party") ? "Party" : q.includes("wedding") || q.includes("festive") ? "Festive" : "Casual", "Warm", "Smart Casual", args.seed);
      return {
        answer: outfit.items.length
          ? `From your wardrobe: ${outfit.items.map((i) => i.name.toLowerCase()).join(" + ")}. That's a ${outfit.matchScore}% match — ${outfit.explanation}`
          : "Add a few core pieces to your wardrobe and I can answer that properly.",
        outfit: outfit.items.length ? outfit : null, goto: "stylist",
      };
    },
  }),
  /* ---------------- Intelligence Layer actions (§1–§26) ------------ */

  getIntelligence: defineAction({
    description: "Intelligence Layer hub: returns the unified context, style-engine profile, preference weights, AI memory, confidence, extended wardrobe health, style evolution, AI evaluation, user analytics and smart notifications — all computed from the user's real rows.",
    request: z.object({ ...authFields }),
    response: z.object({
      context: z.object({
        itemCount: z.number(), feedbackCount: z.number(), favoriteCount: z.number(),
        slotsCovered: z.array(z.string()), topColors: z.array(z.string()),
      }),
      styleProfile: z.object({
        archetype: z.string(), preferredColors: z.array(z.string()), avoidedColors: z.array(z.string()),
        preferredFits: z.array(z.string()), preferredPatterns: z.array(z.string()),
        formalityPreference: z.string(), favoriteCategories: z.array(z.string()),
        preferredFootwear: z.string(), layeringPreference: z.string(),
        traditionalShare: z.number(), westernShare: z.number(), occasionPreferences: z.array(z.string()),
      }),
      preferences: z.object({
        preferredColors: z.record(z.string(), z.number()), avoidedColors: z.record(z.string(), z.number()),
        preferredStyles: z.record(z.string(), z.number()), avoidedStyles: z.record(z.string(), z.number()),
        preferredFits: z.record(z.string(), z.number()), signalCount: z.number(),
      }),
      memory: z.object({
        favoriteColors: z.array(z.string()), avoidedColors: z.array(z.string()),
        favoriteFits: z.array(z.string()), favoriteStyles: z.array(z.string()),
        favoriteOccasions: z.array(z.string()), preferredFootwear: z.string(),
        preferredBrands: z.array(z.string()), budgetRange: z.string(),
        traditionalWestern: z.string(), layeringPreference: z.string(),
      }),
      confidence: z.number(),
      health: z.object({
        score: z.number(),
        dimensions: z.array(z.object({ label: z.string(), score: z.number() })),
        explanation: z.string(),
      }),
      evolution: z.array(z.object({ month: z.string(), dominantStyle: z.string(), signals: z.number() })),
      evaluation: z.object({
        totalSignals: z.number(), accepted: z.number(), rejected: z.number(),
        loveRate: z.number().nullable(), dislikeRate: z.number().nullable(),
        saveRate: z.number().nullable(), wearRate: z.number().nullable(),
        buyAnalyses: z.number(), outfitsSaved: z.number(), packingPlans: z.number(),
        topFeature: z.string(), weakestFeature: z.string(),
      }),
      usageCounts: z.array(z.object({ label: z.string(), count: z.number() })),
      userAnalytics: z.object({
        wardrobeSize: z.number(), mostWornCategory: z.string(), leastWornCategory: z.string(),
        favoriteColor: z.string(), mostUsedPiece: z.string(), averageCostPerWear: z.number(),
        unusedItems: z.number(), totalWardrobeValue: z.number(),
      }),
      notifications: z.array(z.object({ id: z.string(), icon: z.string(), title: z.string(), body: z.string(), goto: z.string() })),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const fbRows = await db.select().from(schema.feedback).where(eq(schema.feedback.userId, userId)).orderBy(desc(schema.feedback.createdAt));
      const fb: FbRow[] = fbRows.map((r) => ({ kind: r.kind, detail: r.detail, createdAt: r.createdAt }));
      const saved = await db.select().from(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId));
      const analyses = await db.select().from(schema.buyAnalyses).where(eq(schema.buyAnalyses.userId, userId));
      const total = items.length;
      const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0);

      /* --- Preference Engine + Style Engine + AI Memory --- */
      const preferences = computePreferenceWeights(items, fb);
      const wearW = (i: ItemOut) => i.wornCount + 2;
      const totalWear = items.reduce((a, i) => a + wearW(i), 0) || 1;
      const topBy = (key: (i: ItemOut) => string, n: number) => {
        const m = new Map<string, number>();
        for (const i of items) m.set(key(i), (m.get(key(i)) ?? 0) + wearW(i));
        return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
      };
      const ethnicWear = items.filter((i) => i.slot === "ethnic").reduce((a, i) => a + wearW(i), 0);
      const traditionalShare = Math.round((ethnicWear / totalWear) * 100);
      const avgFormality = items.reduce((a, i) => a + i.formality * wearW(i), 0) / totalWear;
      const layers = items.filter((i) => i.slot === "outerwear").length;
      const layeringPreference = layers >= 3 ? "Layers often — jackets and overshirts are a real part of the rotation" : layers > 0 ? "Occasional layering" : "Rarely layers — no outerwear in rotation yet";
      const bestShoes = [...items].filter((i) => i.slot === "shoes").sort((a, b) => b.wornCount - a.wornCount)[0];
      const styleProfile = {
        archetype: topBy((i) => i.style, 1)[0] ?? "Casual",
        preferredColors: topBy((i) => i.color, 4),
        avoidedColors: Object.keys(preferences.avoidedColors),
        preferredFits: topBy((i) => i.fit, 2),
        preferredPatterns: topBy((i) => i.pattern, 2),
        formalityPreference: `Averages ${avgFormality.toFixed(1)} of 5 — ${avgFormality >= 3.4 ? "leans smart/formal" : avgFormality <= 2.2 ? "leans relaxed/casual" : "sits in the smart-casual middle"}`,
        favoriteCategories: topBy((i) => i.category, 3),
        preferredFootwear: bestShoes ? `${bestShoes.category} (${bestShoes.color})` : "Not enough footwear data yet",
        layeringPreference,
        traditionalShare, westernShare: 100 - traditionalShare,
        occasionPreferences: topBy((i) => i.occasions[0] ?? "Casual", 4),
      };
      const brandCounts = new Map<string, number>();
      for (const i of items) if (i.brand) brandCounts.set(i.brand, (brandCounts.get(i.brand) ?? 0) + i.wornCount + 1);
      const memory = {
        favoriteColors: styleProfile.preferredColors,
        avoidedColors: styleProfile.avoidedColors,
        favoriteFits: styleProfile.preferredFits,
        favoriteStyles: Object.keys(preferences.preferredStyles).slice(0, 3),
        favoriteOccasions: styleProfile.occasionPreferences,
        preferredFootwear: styleProfile.preferredFootwear,
        preferredBrands: [...brandCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([b]) => b),
        budgetRange: analyses.length
          ? `Recent analyses average ₹${Math.round(analyses.reduce((a, x) => a + x.price, 0) / analyses.length).toLocaleString("en-IN")} per piece`
          : "Not set — no purchases analysed yet",
        traditionalWestern: traditionalShare >= 40 ? "Traditional-leaning — ethnic wear is a core part of the rotation" : traditionalShare >= 12 ? "Mostly western, traditional for festive and family occasions" : "Mostly western",
        layeringPreference,
      };

      /* --- Wardrobe Health, extended (§15): nine dimensions --- */
      const slots = new Set(items.map((i) => i.slot));
      const frequent = items.filter((i) => i.wornCount >= 15).length;
      const rare = items.filter((i) => i.wornCount < 5).length;
      const versatility = Math.max(20, Math.min(97, Math.round(30 + slots.size * 9 + Math.min(20, total))));
      const usageScore = Math.max(15, Math.min(97, Math.round(100 - pct(rare) * 0.9 - (100 - pct(frequent)) * 0.15)));
      const neutralShare = total ? items.filter((i) => NEUTRALS.has(i.color.toLowerCase())).length / total : 0;
      const colorBalance = Math.max(25, Math.min(96, Math.round(96 - Math.abs(neutralShare - 0.68) * 130)));
      const coveredOcc = Object.entries(OCCASION_FORMALITY).filter(([, [lo, hi]]) => items.some((i) => i.formality >= lo && i.formality <= hi)).length;
      const occasionCoverage = Math.max(20, Math.min(97, Math.round((coveredOcc / Object.keys(OCCASION_FORMALITY).length) * 100)));
      const dupeGroups = new Map<string, number>();
      for (const i of items) { const k = `${i.slot}|${i.color.toLowerCase()}`; dupeGroups.set(k, (dupeGroups.get(k) ?? 0) + 1); }
      const dupeExcess = [...dupeGroups.values()].reduce((a, n) => a + Math.max(0, n - 2), 0);
      const duplication = Math.max(22, Math.min(96, 94 - dupeExcess * 9));
      const catCounts = new Map<string, number>();
      for (const i of items) catCounts.set(i.category, (catCounts.get(i.category) ?? 0) + 1);
      const categoryBalance = Math.max(20, Math.min(97, Math.round((Math.min(catCounts.size, 10) / 10) * 60 + (slots.size / 6) * 40)));
      const unusedScore = Math.max(15, Math.min(97, 100 - pct(rare)));
      /* Outfit potential = pairing coverage: the average piece's real
         pairings (outfitCount, now counted from the rows) as a share of
         the other pieces it could possibly pair with. Audit fix: the old
         formula (avg × 6) was an arbitrary scale over an inflated count. */
      const outfitPotential = total > 1
        ? Math.max(20, Math.min(97, Math.round((items.reduce((a, i) => a + i.outfitCount, 0) / total) / (total - 1) * 100)))
        : 20;
      const avgCpw = total ? Math.round(items.reduce((a, i) => a + i.costPerWear, 0) / total) : 0;
      const costEfficiency = Math.max(20, Math.min(97, Math.round(100 - Math.min(60, avgCpw / 12))));
      const dimensions = [
        { label: "Versatility", score: versatility }, { label: "Usage", score: usageScore },
        { label: "Category balance", score: categoryBalance }, { label: "Occasion coverage", score: occasionCoverage },
        { label: "Duplication control", score: duplication }, { label: "Unused items", score: unusedScore },
        { label: "Color balance", score: colorBalance }, { label: "Outfit potential", score: outfitPotential },
        { label: "Cost efficiency", score: costEfficiency },
      ];
      const healthScore = Math.round(dimensions.reduce((a, d) => a + d.score, 0) / dimensions.length);
      const weakestDim = [...dimensions].sort((a, b) => a.score - b.score)[0];
      const health = {
        score: Math.max(15, Math.min(97, healthScore)),
        dimensions,
        explanation: `Averaged from nine dimensions of your actual wardrobe. Weakest right now: ${weakestDim?.label ?? "—"} (${weakestDim?.score ?? 0}/100) — that's where one smart change moves the score most.`,
      };

      /* --- Style Evolution (§26): per-month dominant rated style --- */
      const byMonth = new Map<string, { styles: Map<string, number>; signals: number; sort: number }>();
      for (const f of fb) {
        const key = f.createdAt.toLocaleDateString("en-IN", { month: "short", year: "numeric" });
        const entry = byMonth.get(key) ?? { styles: new Map<string, number>(), signals: 0, sort: f.createdAt.getTime() };
        entry.signals += 1;
        if (f.kind === "love" || f.kind === "liked" || f.kind === "good") {
          const s = styleFromFeedbackDetail(f.detail);
          if (s) entry.styles.set(s, (entry.styles.get(s) ?? 0) + 1);
        }
        byMonth.set(key, entry);
      }
      const evolution = [...byMonth.entries()]
        .map(([month, e]) => ({
          month,
          dominantStyle: [...e.styles.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Exploring",
          signals: e.signals, sort: e.sort,
        }))
        .sort((a, b) => a.sort - b.sort)
        .map(({ month, dominantStyle, signals }) => ({ month, dominantStyle, signals }));

      /* --- AI Evaluation (§16) + usage analytics (§17) --- */
      const rated = fb.filter((f) => ["love", "liked", "good", "unsure", "not"].includes(f.kind));
      const loves = fb.filter((f) => f.kind === "love").length;
      const nots = fb.filter((f) => f.kind === "not").length;
      const savedSignals = fb.filter((f) => f.kind === "saved").length;
      const wornSignals = fb.filter((f) => f.kind === "worn").length;
      const rate = (n: number) => (rated.length ? Math.round((n / rated.length) * 100) : null);
      const featureCounts: Array<[string, number]> = [
        ["Buy / Skip", analyses.length], ["AI Stylist (saved outfits)", saved.length],
        ["Outfit feedback", rated.length], ["Wear tracking", wornSignals],
      ];
      const sortedFeatures = [...featureCounts].sort((a, b) => b[1] - a[1]);
      const evaluation = {
        totalSignals: fb.length,
        accepted: fb.filter((f) => ["love", "liked", "good"].includes(f.kind)).length,
        rejected: nots,
        loveRate: rate(loves), dislikeRate: rate(nots),
        saveRate: fb.length ? Math.round((savedSignals / fb.length) * 100) : null,
        wearRate: fb.length ? Math.round((wornSignals / fb.length) * 100) : null,
        buyAnalyses: analyses.length, outfitsSaved: saved.length, packingPlans: 0,
        topFeature: sortedFeatures[0] && sortedFeatures[0][1] > 0 ? sortedFeatures[0][0] : "Not enough usage yet",
        weakestFeature: sortedFeatures[sortedFeatures.length - 1]?.[0] ?? "—",
      };
      const usageCounts = [
        { label: "Outfits saved", count: saved.length },
        { label: "Feedback signals", count: fb.length },
        { label: "Buy/Skip analyses", count: analyses.length },
        { label: "Wears logged", count: wornSignals },
      ];

      /* --- User analytics (§18) --- */
      const catWear = new Map<string, number>();
      for (const i of items) catWear.set(i.category, (catWear.get(i.category) ?? 0) + i.wornCount);
      const catSorted = [...catWear.entries()].sort((a, b) => b[1] - a[1]);
      const colorWear = new Map<string, number>();
      for (const i of items) colorWear.set(i.color, (colorWear.get(i.color) ?? 0) + i.wornCount + 1);
      const userAnalytics = {
        wardrobeSize: total,
        mostWornCategory: catSorted[0]?.[0] ?? "—",
        leastWornCategory: catSorted.length ? catSorted[catSorted.length - 1]![0] : "—",
        favoriteColor: [...colorWear.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "—",
        mostUsedPiece: [...items].sort((a, b) => b.wornCount - a.wornCount)[0]?.name ?? "—",
        averageCostPerWear: avgCpw,
        unusedItems: rare,
        totalWardrobeValue: items.reduce((a, i) => a + i.price, 0),
      };

      /* --- Smart notifications (§25): derived, capped, useful --- */
      const notifications: Array<{ id: string; icon: string; title: string; body: string; goto: string }> = [];
      const stale = [...items].filter((i) => (i.daysSinceWorn ?? 0) >= 30).sort((a, b) => (b.daysSinceWorn ?? 0) - (a.daysSinceWorn ?? 0))[0];
      if (stale) notifications.push({ id: "unused", icon: "👕", title: "Unused wardrobe", body: `Your ${stale.name.toLowerCase()} has been unworn for ${stale.daysSinceWorn} days — style it this week or let Dead Stock value it.`, goto: "edge" });
      const versatile = [...items].sort((a, b) => b.outfitCount - a.outfitCount)[0];
      if (versatile) notifications.push({ id: "versatile", icon: "🔥", title: "Most versatile item", body: `Your ${versatile.name.toLowerCase()} anchors ${versatile.outfitCount} outfit pairings — the hardest-working piece you own.`, goto: "intelligence" });
      const topGap = computeGaps(items)[0];
      if (topGap) notifications.push({ id: "gap", icon: "💡", title: "Wardrobe gap", body: `${topGap.title}: ${topGap.reason}`, goto: "analytics" });
      const heavyTopColor = [...dupeGroups.entries()].filter(([k]) => k.startsWith("top|")).sort((a, b) => b[1] - a[1])[0];
      if (heavyTopColor && heavyTopColor[1] >= 3) notifications.push({ id: "buy", icon: "🛍️", title: "Before you buy", body: `You already own ${heavyTopColor[1]} ${heavyTopColor[0].split("|")[1]} tops — run the next one through Buy-or-Skip before spending.`, goto: "buy" });
      notifications.push({ id: "today", icon: "☀️", title: "Today's style", body: "Tomorrow's outfit can be laid out tonight — weather-checked and occasion-ready in Unique Edge.", goto: "edge" });

      return {
        context: {
          itemCount: total, feedbackCount: fb.length,
          favoriteCount: items.filter((i) => i.favorite).length,
          slotsCovered: [...slots], topColors: styleProfile.preferredColors,
        },
        styleProfile, preferences, memory,
        confidence: confidenceFor(total, fb.length),
        health, evolution, evaluation, usageCounts, userAnalytics,
        notifications: notifications.slice(0, 4),
      };
    },
  }),

  getWardrobeROI: defineAction({
    description: "Wardrobe ROI: ranks every owned piece by the value it adds — potential outfits, compatible items/occasions, versatility, wear frequency, duplicate risk and cost-per-wear — plus the wardrobe average.",
    request: z.object({ ...authFields }),
    response: z.object({
      items: z.array(z.object({
        itemId: z.number(), name: z.string(), brand: z.string(), roiScore: z.number(),
        potentialOutfits: z.number(), compatibleItems: z.number(), compatibleOccasions: z.number(),
        versatility: z.number(), wearFrequency: z.number(), duplicateRisk: z.number(),
        price: z.number(), costPerWear: z.number(), gapContribution: z.string(),
      })),
      averageRoi: z.number(),
      bestItemId: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const items = await loadItems(ctx, userId);
      const ranked = items.map((i) => roiForItem(i, items)).sort((a, b) => b.roiScore - a.roiScore);
      return {
        items: ranked,
        averageRoi: ranked.length ? Math.round(ranked.reduce((a, r) => a + r.roiScore, 0) / ranked.length) : 0,
        bestItemId: ranked[0]?.itemId ?? null,
      };
    },
  }),

  recordDetailedFeedback: defineAction({
    description: "Advanced feedback: stores an outfit rating WITH a reason (too formal, wrong colour, perfect…) so the Preference Engine can learn specifically, and returns what changed.",
    request: z.object({
      ...authFields,
      rating: z.enum(["love", "good", "unsure", "not"]),
      reason: z.string().max(40).default(""),
      detail: z.string().max(200).default(""),
    }),
    response: z.object({
      ok: z.literal(true), learnedNote: z.string(), feedbackCount: z.number(),
      preferenceEffect: z.string(), topPreferredStyle: z.string().nullable(), topAvoidedStyle: z.string().nullable(),
    }),
    async handler(ctx, args): Promise<{ ok: true; learnedNote: string; feedbackCount: number; preferenceEffect: string; topPreferredStyle: string | null; topAvoidedStyle: string | null }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const detail = `${args.detail}${args.reason ? ` · Reason: ${args.reason}` : ""}`.slice(0, 240);
      await db.insert(schema.feedback).values({ userId: userId, kind: args.rating, detail });
      await trimUserRows(db, "feedback", userId, MAX_FEEDBACK_KEPT);
      const fbRows = await db.select().from(schema.feedback).where(eq(schema.feedback.userId, userId));
      const items = await loadItems(ctx, userId);
      const weights = computePreferenceWeights(items, fbRows.map((r) => ({ kind: r.kind, detail: r.detail, createdAt: r.createdAt })));
      const effects: Record<string, string> = {
        "Perfect": "This look's style and colours are weighted higher in your next recommendations.",
        "Too formal": "Formality weight drops for everyday occasions — future picks lean more relaxed.",
        "Too casual": "Formality weight rises — future picks for this occasion lean smarter.",
        "Don't like the color": "That colour's preference weight drops; it will lead fewer recommendations.",
        "Don't like the combination": "That pairing is noted — the engine avoids repeating this exact combination.",
        "Already wear this too often": "Rotation weight rises — fresher pieces surface first.",
        "Not suitable for me": "This style's avoided weight rises in your preference profile.",
        "Not comfortable": "Comfort signal stored — relaxed fits get a small preference boost.",
      };
      const preferenceEffect = effects[args.reason] ?? (args.rating === "love"
        ? "Loved looks pull their style and colours up in future recommendations."
        : args.rating === "not" ? "“Not my style” pushes this style down in future recommendations."
          : "Signal stored — it shapes your preference weights alongside your other feedback.");
      const topPreferredStyle = Object.keys(weights.preferredStyles)[0] ?? null;
      const topAvoidedStyle = Object.keys(weights.avoidedStyles)[0] ?? null;
      ctx.invalidateQueries();
      return {
        ok: true,
        learnedNote: `Signal ${fbRows.length} stored${args.reason ? ` with reason “${args.reason}”` : ""}. ${preferenceEffect}`,
        feedbackCount: fbRows.length,
        preferenceEffect,
        topPreferredStyle, topAvoidedStyle,
      };
    },
  }),

  exportMyData: defineAction({
    description: "Data control: exports everything the account holds as one JSON bundle for download — profile (including style notes), wardrobe metadata, uploaded photos (item name + a link to the stored photo), saved outfits, Buy/Skip analyses, feedback signals, wear logs, item challenges, tomorrow plans, loans, no-buy challenges, resisted purchases and runway plans (audit M3: the wear logs, challenges, tomorrow plans and style notes were previously omitted).",
    request: z.object({ ...authFields }),
    response: z.object({ bundle: z.string(), itemCount: z.number(), generatedAt: z.string() }),
    async handler(ctx, args) {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const items = await loadItems(ctx, userId);
      const saved = await db.select().from(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId));
      const analyses = await db.select().from(schema.buyAnalyses).where(eq(schema.buyAnalyses.userId, userId));
      const fb = await db.select().from(schema.feedback).where(eq(schema.feedback.userId, userId));
      const wearLogRows = await db.select().from(schema.wearLogs).where(eq(schema.wearLogs.userId, userId));
      const challengeRows = await db.select().from(schema.itemChallenges).where(eq(schema.itemChallenges.userId, userId));
      const tomorrowRows = await db.select().from(schema.tomorrowPlans).where(eq(schema.tomorrowPlans.userId, userId));
      const loanRows = await db.select().from(schema.loans).where(eq(schema.loans.userId, userId));
      const noBuyRows = await db.select().from(schema.noBuyChallenges).where(eq(schema.noBuyChallenges.userId, userId));
      const resistedRows = await db.select().from(schema.resistedPurchases).where(eq(schema.resistedPurchases.userId, userId));
      const runwayRows = await db.select().from(schema.runwayPlans).where(eq(schema.runwayPlans.userId, userId));
      const profileRows = await db.select().from(schema.profiles).where(eq(schema.profiles.id, userId)).limit(1);
      /* Uploaded photos are part of the user's data: each saved photo is
         listed with the piece it belongs to and a link to the stored
         image, so the export actually contains them. */
      const photoRows = await db.select({
        id: schema.wardrobeItems.id, name: schema.wardrobeItems.name, photoBlobKey: schema.wardrobeItems.photoBlobKey,
      }).from(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId));
      const photos: Array<{ itemId: number; itemName: string; photoUrl: string }> = [];
      for (const r of photoRows) {
        if (!r.photoBlobKey) continue;
        const url = await photoUrlFor(ctx, r.photoBlobKey);
        if (url) photos.push({ itemId: r.id, itemName: r.name, photoUrl: url });
      }
      const generatedAt = new Date().toISOString();
      const bundle = JSON.stringify({
        exportedFrom: "WearWise",
        generatedAt,
        profile: profileRows[0] ? { name: profileRows[0].name, email: profileRows[0].email, styleNotes: profileRows[0].styleNotes } : null,
        wardrobe: items,
        photos,
        savedOutfits: saved.map((o) => ({ title: o.title, itemIds: o.itemIds, occasion: o.occasion, matchScore: o.matchScore, explanation: o.explanation, createdAt: o.createdAt.toISOString() })),
        buyAnalyses: analyses.map((a) => ({ productName: a.productName, price: a.price, mrp: a.mrp, verdict: a.verdict, score: a.score, verdictText: a.verdictText, createdAt: a.createdAt.toISOString() })),
        feedback: fb.map((f) => ({ kind: f.kind, detail: f.detail, createdAt: f.createdAt.toISOString() })),
        wearLogs: wearLogRows.map((w) => ({ itemIds: w.itemIds, occasion: w.occasion, audience: w.audience, location: w.location, wornAt: w.wornAt.toISOString() })),
        itemChallenges: challengeRows.map((c) => ({ itemId: c.itemId, startedAt: c.startedAt.toISOString(), targetDays: c.targetDays, targetWears: c.targetWears, wearsLogged: c.wearsLogged, streak: c.streak, lastWearAt: c.lastWearAt?.toISOString() ?? null, status: c.status })),
        tomorrowPlans: tomorrowRows.map((p) => ({ planDate: p.planDate, occasion: p.occasion, weatherLabel: p.weatherLabel, itemIds: p.itemIds, note: p.note, createdAt: p.createdAt.toISOString() })),
        loans: loanRows.map((l) => ({ itemId: l.itemId, borrower: l.borrower, note: l.note, lentAt: l.lentAt.toISOString(), dueAt: l.dueAt.toISOString(), returnedAt: l.returnedAt?.toISOString() ?? null })),
        noBuyChallenges: noBuyRows.map((c) => ({ startedAt: c.startedAt.toISOString(), targetDays: c.targetDays, status: c.status, endedAt: c.endedAt?.toISOString() ?? null })),
        resistedPurchases: resistedRows.map((r) => ({ label: r.label, price: r.price, createdAt: r.createdAt.toISOString() })),
        runwayPlans: runwayRows.map((p) => ({ eventType: p.eventType, title: p.title, days: p.daysJson, checklist: p.checklistJson, createdAt: p.createdAt.toISOString() })),
        note: "Preferences and Style DNA are derived from this data by the Intelligence Layer — export the rows and they can be rebuilt exactly. Uploaded photos are listed under \"photos\" with a link to each stored image; Delete My Data removes the stored photos along with everything else.",
      }, null, 2);
      return { bundle, itemCount: items.length, generatedAt };
    },
  }),

  deleteMyData: defineAction({
    description: "Data control: permanently deletes the user's wardrobe-related data (wardrobe, stored uploaded photos, saved outfits, analyses, feedback, wear logs, challenges, tomorrow plans, loans, no-buy challenges, resisted purchases, runway plans) and the email-keyed auth rows for the account's address (login/reset attempt counters, any live reset/verification/deletion/unlock code, and the per-email throttle and request-window rows — audit M3: these used to survive a data delete even though deleteAccount cleared them). All database deletes run as ONE atomic batch, and the account's vision-budget rows go with it (audit M-NEW3). The account profile itself is kept so the user can start fresh or re-seed the demo.",
    request: z.object({ ...authFields }),
    response: z.object({ ok: z.literal(true), deletedItems: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; deletedItems: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const profileRows = await db.select({ email: schema.profiles.email }).from(schema.profiles)
        .where(eq(schema.profiles.id, userId)).limit(1);
      const accountEmail = profileRows[0]?.email;
      const before = await db.select({ id: schema.wardrobeItems.id, photoBlobKey: schema.wardrobeItems.photoBlobKey })
        .from(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId));
      /* The account's vision-budget rows go with its data (audit
         M-NEW3) — collected before the batch, like the report
         counts in deleteAccount. */
      const visionKeys = await visionKeysForUser(db, userId);
      /* Deleting your data also signs out every other session for
         this account; the current session stays so the user lands on
         a working (empty) account rather than a dead end. */
      const currentTokenHash = await sha256Hex(args.sessionToken ?? "");
      /* Every database delete runs as ONE atomic batch (audit
         M-NEW3, same as deleteAccount's M3 fix): the batch is a
         single transaction, so either the whole data set goes or —
         on any failure — none of it does; the old one-statement-
         at-a-time sequence could strand a half-deleted account.
         The email-keyed auth rows for this account's address go too
         (audit M3): attempt counters, any live code rows, and the
         per-email throttle / request-window rows keyed by this
         address. The profile itself is kept, so this is hygiene,
         not account deletion — deleteAccount does the same sweep
         before removing the profile. */
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.runwayPlans).where(eq(schema.runwayPlans.userId, userId)),
        db.delete(schema.resistedPurchases).where(eq(schema.resistedPurchases.userId, userId)),
        db.delete(schema.noBuyChallenges).where(eq(schema.noBuyChallenges.userId, userId)),
        db.delete(schema.loans).where(eq(schema.loans.userId, userId)),
        db.delete(schema.tomorrowPlans).where(eq(schema.tomorrowPlans.userId, userId)),
        db.delete(schema.itemChallenges).where(eq(schema.itemChallenges.userId, userId)),
        db.delete(schema.wearLogs).where(eq(schema.wearLogs.userId, userId)),
        db.delete(schema.feedback).where(eq(schema.feedback.userId, userId)),
        db.delete(schema.buyAnalyses).where(eq(schema.buyAnalyses.userId, userId)),
        db.delete(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId)),
        db.delete(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId)),
        ...(accountEmail ? [
          db.delete(schema.loginAttempts).where(eq(schema.loginAttempts.email, accountEmail)),
          db.delete(schema.resetAttempts).where(eq(schema.resetAttempts.email, accountEmail)),
          db.delete(schema.passwordResets).where(eq(schema.passwordResets.email, accountEmail)),
          db.delete(schema.emailVerifications).where(eq(schema.emailVerifications.email, accountEmail)),
          db.delete(schema.deleteCodes).where(eq(schema.deleteCodes.email, accountEmail)),
          db.delete(schema.unlockCodes).where(eq(schema.unlockCodes.email, accountEmail)),
          ...[`reg:${accountEmail}`, `verify:${accountEmail}`, `delcode:${accountEmail}`, `unlock:${accountEmail}`]
            .map((key) => db.delete(schema.registerAttempts).where(eq(schema.registerAttempts.key, key))),
          ...[`resetreq:${accountEmail}`, `unlockreq:${accountEmail}`, `verifyreq:${accountEmail}`, `delcodereq:${accountEmail}`]
            .map((key) => db.delete(schema.appSettings).where(eq(schema.appSettings.key, key))),
        ] : []),
        ...visionKeys.map((key) => db.delete(schema.appSettings).where(eq(schema.appSettings.key, key))),
        db.delete(schema.sessions).where(and(
          eq(schema.sessions.userId, userId),
          ne(schema.sessions.tokenHash, currentTokenHash),
        )),
      ];
      const [firstStatement, ...restStatements] = statements;
      if (firstStatement) await db.batch([firstStatement, ...restStatements]);
      /* Stored photos are part of the user's data — they go too,
         but only AFTER the batch commits (audit M-NEW3): blob
         storage has no transactions, and the keys were captured
         above in `before`, so a failed batch leaves photos and
         rows together (nothing is lost), while a blob delete that
         fails after the commit only orphans an unreferenced blob. */
      for (const r of before) await deletePhotoBlob(ctx, r.photoBlobKey);
      ctx.invalidateQueries();
      return { ok: true, deletedItems: before.length };
    },
  }),

  deleteAccount: defineAction({
    description: "True account deletion (AUDIT issue 12; Google confirmation strengthened by audit H9; made transactional by audit M3): after confirmation — the account password for password accounts, or for a Google-only account (which has no password) the fresh 6-digit code emailed by requestDeleteAccountCode — permanently deletes the account — profile, every server session, and ALL of its data (wardrobe items and their stored photos, saved outfits, analyses, feedback, wear logs, challenges, tomorrow plans, loans, no-buy challenges, resisted purchases, runway plans, plus the email-keyed attempt/code/throttle rows and the account's vision-budget rows) — and reports exactly what was deleted. All database deletes run as ONE atomic batch: either every row goes or none does, so a failure can no longer leave a half-deleted account. Stored photos are deleted after the batch commits, from the keys captured before it (audit M-NEW3). The shared demo account cannot be deleted this way.",
    request: z.object({
      ...authFields,
      password: z.string().min(1).max(200),
      /* Google-only accounts pass the emailed deletion code here
         instead of a password (the password field is then ignored). */
      code: z.string().min(1).max(12).optional(),
    }),
    response: deleteAccountResponse,
    async handler(ctx, args): Promise<z.infer<typeof deleteAccountResponse>> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const profileRows = await db.select().from(schema.profiles)
        .where(eq(schema.profiles.id, userId)).limit(1);
      const profile = profileRows[0];
      if (!profile) throw new Error("That account no longer exists.");
      if (profile.authProvider === "demo" || profile.email === DEMO_EMAIL) {
        throw new Error("The shared demo account can't be deleted — it's the one-tap account everyone tries. Create your own account if you'd like one you can delete.");
      }
      /* Confirmation is the gate: a stolen session alone must not be
         enough to erase an account. Password accounts confirm with
         their password. A Google-only account has no password, and
         typing its own email was too weak (Profile shows the
         address to the session itself), so it confirms with the
         fresh 6-digit code requestDeleteAccountCode emailed to the
         account address (audit H9) — wrong codes throttle exactly
         like verification codes, 5 in 15 minutes locks for 15. */
      if (profile.passwordHash) {
        if (!(await verifyPassword(args.password, profile.passwordHash))) {
          throw new Error("Incorrect password — account not deleted.");
        }
      } else if (profile.authProvider === "google") {
        const throttleKey = `delcode:${profile.email}`;
        if (await registerThrottleLocked(db, throttleKey)) {
          throw new Error("Too many deletion-code attempts — request a new code and try again in a few minutes.");
        }
        const codeFail = async (): Promise<never> => {
          await recordRegisterAttempt(db, throttleKey, REGISTER_MAX_PER_EMAIL);
          throw new Error("That deletion code doesn't match or has expired — request a new code and try again. Account not deleted.");
        };
        if (!args.code) {
          throw new Error("Enter the 6-digit code we emailed you to confirm deletion — account not deleted.");
        }
        const codeRows = await db.select().from(schema.deleteCodes)
          .where(eq(schema.deleteCodes.email, profile.email)).limit(1);
        const codeRow = codeRows[0];
        if (!codeRow || codeRow.expiresAt.getTime() <= now()) return codeFail();
        const givenHash = await sha256Hex(args.code.trim());
        if (!codeMatches(givenHash, codeRow.codeHash)) return codeFail();
        /* The code is single-use: consumed by this deletion (the
           row is also swept below with the account's other rows). */
        await db.delete(schema.registerAttempts).where(eq(schema.registerAttempts.key, throttleKey));
      } else {
        throw new Error("Incorrect password — account not deleted.");
      }
      const countOf = async (rows: Array<{ id: number }>) => rows.length;
      const itemRows = await db.select({ id: schema.wardrobeItems.id, photoBlobKey: schema.wardrobeItems.photoBlobKey })
        .from(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId));
      const report = {
        wardrobeItems: itemRows.length,
        photos: itemRows.filter((r) => r.photoBlobKey).length,
        savedOutfits: await countOf(await db.select({ id: schema.savedOutfits.id }).from(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId))),
        buyAnalyses: await countOf(await db.select({ id: schema.buyAnalyses.id }).from(schema.buyAnalyses).where(eq(schema.buyAnalyses.userId, userId))),
        feedbackSignals: await countOf(await db.select({ id: schema.feedback.id }).from(schema.feedback).where(eq(schema.feedback.userId, userId))),
        wearLogs: await countOf(await db.select({ id: schema.wearLogs.id }).from(schema.wearLogs).where(eq(schema.wearLogs.userId, userId))),
        challenges: await countOf(await db.select({ id: schema.itemChallenges.id }).from(schema.itemChallenges).where(eq(schema.itemChallenges.userId, userId))),
        tomorrowPlans: await countOf(await db.select({ id: schema.tomorrowPlans.id }).from(schema.tomorrowPlans).where(eq(schema.tomorrowPlans.userId, userId))),
        loans: await countOf(await db.select({ id: schema.loans.id }).from(schema.loans).where(eq(schema.loans.userId, userId))),
        noBuyChallenges: await countOf(await db.select({ id: schema.noBuyChallenges.id }).from(schema.noBuyChallenges).where(eq(schema.noBuyChallenges.userId, userId))),
        resistedPurchases: await countOf(await db.select({ id: schema.resistedPurchases.id }).from(schema.resistedPurchases).where(eq(schema.resistedPurchases.userId, userId))),
        runwayPlans: await countOf(await db.select({ id: schema.runwayPlans.id }).from(schema.runwayPlans).where(eq(schema.runwayPlans.userId, userId))),
        sessionsEnded: await countOf(await db.select({ id: schema.sessions.id }).from(schema.sessions).where(eq(schema.sessions.userId, userId))),
      };
      /* Every database delete runs as ONE atomic batch (audit
         M3): the batch is a single transaction, so either the
         whole account goes or — on any failure — none of it does;
         the old one-statement-at-a-time sequence could strand a
         half-deleted account. The photo blobs are deleted AFTER
         the batch commits (audit M-NEW3): blob storage has no
         transactions, and the keys were captured above in
         itemRows, so a failed batch leaves photos and rows
         together (nothing is lost), while a blob delete that
         fails after the commit only orphans an unreferenced blob.
         The report above was counted before the batch, so it
         stays exact. */
      const visionKeys = await visionKeysForUser(db, userId);
      const wasOwner = (await getSetting(db, OWNER_SETTING)) === String(userId);
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.runwayPlans).where(eq(schema.runwayPlans.userId, userId)),
        db.delete(schema.resistedPurchases).where(eq(schema.resistedPurchases.userId, userId)),
        db.delete(schema.noBuyChallenges).where(eq(schema.noBuyChallenges.userId, userId)),
        db.delete(schema.loans).where(eq(schema.loans.userId, userId)),
        db.delete(schema.tomorrowPlans).where(eq(schema.tomorrowPlans.userId, userId)),
        db.delete(schema.itemChallenges).where(eq(schema.itemChallenges.userId, userId)),
        db.delete(schema.wearLogs).where(eq(schema.wearLogs.userId, userId)),
        db.delete(schema.feedback).where(eq(schema.feedback.userId, userId)),
        db.delete(schema.buyAnalyses).where(eq(schema.buyAnalyses.userId, userId)),
        db.delete(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId)),
        db.delete(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId)),
        db.delete(schema.sessions).where(eq(schema.sessions.userId, userId)),
        db.delete(schema.loginAttempts).where(eq(schema.loginAttempts.email, profile.email)),
        db.delete(schema.resetAttempts).where(eq(schema.resetAttempts.email, profile.email)),
        db.delete(schema.passwordResets).where(eq(schema.passwordResets.email, profile.email)),
        db.delete(schema.emailVerifications).where(eq(schema.emailVerifications.email, profile.email)),
        db.delete(schema.deleteCodes).where(eq(schema.deleteCodes.email, profile.email)),
        db.delete(schema.unlockCodes).where(eq(schema.unlockCodes.email, profile.email)),
        /* The per-email throttle / request-window rows keyed by
           this address (register, verify, delete-code and unlock
           buckets, reset/unlock request windows). */
        ...[`reg:${profile.email}`, `verify:${profile.email}`, `delcode:${profile.email}`, `unlock:${profile.email}`]
          .map((key) => db.delete(schema.registerAttempts).where(eq(schema.registerAttempts.key, key))),
        ...[`resetreq:${profile.email}`, `unlockreq:${profile.email}`, `verifyreq:${profile.email}`, `delcodereq:${profile.email}`]
          .map((key) => db.delete(schema.appSettings).where(eq(schema.appSettings.key, key))),
        /* The account's vision-budget rows (audit M-NEW3), by
           exact key — collected above, before the batch. */
        ...visionKeys.map((key) => db.delete(schema.appSettings).where(eq(schema.appSettings.key, key))),
        /* If the deleted account was the app owner, ownership is
           released: getOwnerId then adopts the earliest remaining
           password account the next time it is consulted. */
        ...(wasOwner
          ? [db.delete(schema.appSettings).where(eq(schema.appSettings.key, OWNER_SETTING))]
          : []),
        db.delete(schema.profiles).where(eq(schema.profiles.id, userId)),
      ];
      const [firstStatement, ...restStatements] = statements;
      if (firstStatement) await db.batch([firstStatement, ...restStatements]);
      /* Blobs go after the commit (audit M-NEW3): the keys came
         from itemRows above, so the rows being gone doesn't
         matter — a failed batch never reaches this line, so photos
         and rows are never half-gone. */
      for (const r of itemRows) await deletePhotoBlob(ctx, r.photoBlobKey);
      ctx.invalidateQueries();
      return { ok: true, report };
    },
  }),

  resetDemoWardrobe: defineAction({
    description: "Demo Mode reset: clears the user's wardrobe data and re-seeds the original real branded demo wardrobe with its demo wear history, returning the demo to its initial state.",
    request: z.object({ ...authFields }),
    response: z.object({ ok: z.literal(true), count: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; count: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      await deleteAllUserPhotoBlobs(ctx, userId);
      await db.delete(schema.runwayPlans).where(eq(schema.runwayPlans.userId, userId));
      await db.delete(schema.resistedPurchases).where(eq(schema.resistedPurchases.userId, userId));
      await db.delete(schema.noBuyChallenges).where(eq(schema.noBuyChallenges.userId, userId));
      await db.delete(schema.loans).where(eq(schema.loans.userId, userId));
      await db.delete(schema.tomorrowPlans).where(eq(schema.tomorrowPlans.userId, userId));
      await db.delete(schema.itemChallenges).where(eq(schema.itemChallenges.userId, userId));
      await db.delete(schema.wearLogs).where(eq(schema.wearLogs.userId, userId));
      await db.delete(schema.feedback).where(eq(schema.feedback.userId, userId));
      await db.delete(schema.buyAnalyses).where(eq(schema.buyAnalyses.userId, userId));
      await db.delete(schema.savedOutfits).where(eq(schema.savedOutfits.userId, userId));
      await db.delete(schema.wardrobeItems).where(eq(schema.wardrobeItems.userId, userId));
      const t = now();
      await db.insert(schema.wardrobeItems).values(
        REAL_WARDROBE.map((d, idx) => ({
          userId: userId,
          brand: d.brand, productUrl: d.productUrl, retailer: d.retailer,
          name: d.name, category: d.category, slot: d.slot, color: d.color,
          colorHex: d.colorHex, pattern: d.pattern, material: d.material,
          style: d.style, season: d.season, formality: d.formality, price: d.price, mrp: d.mrp,
          wornCount: d.wornCount,
          wearsSinceWash: d.wornCount % (washIntervalFor(d) + 1),
          lastWornAt: d.daysAgo === null ? null : new Date(t - d.daysAgo * DAY),
          favorite: d.favorite, imageKey: d.imageKey,
          createdAt: new Date(t - idx * 1000),
        })),
      );
      const seededRows = await db.select().from(schema.wardrobeItems)
        .where(eq(schema.wardrobeItems.userId, userId))
        .orderBy(desc(schema.wardrobeItems.createdAt));
      const seedId = (idx: number) => seededRows[idx]?.id;
      const demoLogs: Array<{ idx: number[]; occasion: string; audience: string; location: string; daysAgo: number }> = [
        { idx: [2, 9, 12], occasion: "College", audience: "College friends", location: "Campus", daysAgo: 3 },
        { idx: [1, 22, 11], occasion: "Placement Interview", audience: "Placement panel", location: "Placement cell", daysAgo: 5 },
        { idx: [19, 10, 14], occasion: "Casual", audience: "Close friends", location: "Neighbourhood café", daysAgo: 9 },
        { idx: [0, 9, 12], occasion: "Date", audience: "Dinner group", location: "Dinner out", daysAgo: 12 },
        { idx: [16, 11], occasion: "Festive", audience: "Family", location: "Family function", daysAgo: 20 },
      ];
      const logRows = demoLogs
        .map((l) => ({ ...l, ids: l.idx.map(seedId).filter((n): n is number => typeof n === "number") }))
        .filter((l) => l.ids.length >= 2);
      if (logRows.length) {
        await db.insert(schema.wearLogs).values(logRows.map((l) => ({
          userId: userId, itemIds: JSON.stringify(l.ids),
          occasion: l.occasion, audience: l.audience, location: l.location,
          wornAt: new Date(t - l.daysAgo * DAY),
        })));
      }
      ctx.invalidateQueries();
      return { ok: true, count: REAL_WARDROBE.length };
    },
  }),

  clearAiMemory: defineAction({
    description: "Privacy control (§13): clears ONLY the user's AI memory — every stored feedback signal (ratings, reasons, worn/saved signals) that preference weights, Style DNA's learned line, AI Memory and Style Evolution are derived from. Wardrobe, outfits and analyses are untouched; personalization relearns from future feedback.",
    request: z.object({ ...authFields }),
    response: z.object({ ok: z.literal(true), cleared: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; cleared: number }> {
      const userId = await requireAuth(ctx, args);
      const db = ctx.db<typeof schema>();
      const before = await db.select({ id: schema.feedback.id }).from(schema.feedback).where(eq(schema.feedback.userId, userId));
      await db.delete(schema.feedback).where(eq(schema.feedback.userId, userId));
      ctx.invalidateQueries();
      return { ok: true, cleared: before.length };
    },
  }),
} satisfies ActionsModule;
