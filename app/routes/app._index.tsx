import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  ClipboardEvent as ReactClipboardEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from "react";

import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";

import {
  useFetcher,
  useLoaderData,
} from "react-router";

import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";


type Location = {
  id: string;
  name: string;
  isActive: boolean;
};


type InventoryRow = {
  variantId: string;
  productId: string;
  inventoryItemId: string;
  sku: string;
  price: string;

  inventory: Record<string, number | null>;
  inventoryLevelsComplete: boolean;
};


type ProductFieldOwner = "PRODUCT" | "PRODUCTVARIANT";

type ProductFieldColumn = {
  id: string;
  label: string;
  ownerType: ProductFieldOwner;
  kind: "standard" | "metafield";
  namespace?: string;
  key?: string;
  type?: string;
  adminAccess?: string;
  choices?: string[];
};

type ProductFieldValue = {
  value: string | null;
  compareDigest: string | null;
};

type ProductFieldsResult = {
  requestKey: string;
  values: Record<string, ProductFieldValue>;
  error: string;
  referenceLabels?: Record<string, string>;
};

const STANDARD_PRODUCT_COLUMNS: ProductFieldColumn[] = [
  { id: "title", label: "Product title", ownerType: "PRODUCT", kind: "standard" },
  { id: "descriptionHtml", label: "Description HTML", ownerType: "PRODUCT", kind: "standard" },
  { id: "vendor", label: "Vendor", ownerType: "PRODUCT", kind: "standard" },
  { id: "productType", label: "Product type", ownerType: "PRODUCT", kind: "standard" },
  { id: "tags", label: "Tags", ownerType: "PRODUCT", kind: "standard" },
  { id: "status", label: "Status", ownerType: "PRODUCT", kind: "standard" },
  { id: "seoTitle", label: "SEO title", ownerType: "PRODUCT", kind: "standard" },
  { id: "seoDescription", label: "SEO description", ownerType: "PRODUCT", kind: "standard" },
  { id: "handle", label: "URL handle", ownerType: "PRODUCT", kind: "standard" },
  { id: "barcode", label: "Barcode", ownerType: "PRODUCTVARIANT", kind: "standard" },
  { id: "compareAtPrice", label: "Compare-at price", ownerType: "PRODUCTVARIANT", kind: "standard" },
];

const PRICE_COLUMN: ProductFieldColumn = { id: "price", label: "Price", ownerType: "PRODUCTVARIANT", kind: "standard" };
const ALL_STANDARD_COLUMNS = [...STANDARD_PRODUCT_COLUMNS, PRICE_COLUMN];

const STANDARD_FIELD_SELECTIONS: Record<string, string> = {
  price: "price",
  title: "title", descriptionHtml: "descriptionHtml", vendor: "vendor",
  productType: "productType", tags: "tags", status: "status",
  seoTitle: "seo { title }", seoDescription: "seo { description }", handle: "handle",
  barcode: "barcode", compareAtPrice: "compareAtPrice",
};

function productFieldKey(ownerId: string, columnId: string) {
  return `${ownerId}::${columnId}`;
}

function definitionToColumn(field: any, ownerType: ProductFieldOwner): ProductFieldColumn {
  return {
    id: `${ownerType}:${field.namespace}.${field.key}`,
    label: field.name,
    ownerType,
    kind: "metafield",
    namespace: field.namespace,
    key: field.key,
    type: field.type?.name,
    adminAccess: field.access?.admin,
    choices: getFieldChoices(field.validations),
  };
}

// V2.4: existing Shopify reference resources (no uploads or deletion).
const REFERENCE_TYPES = new Set(["metaobject_reference", "list.metaobject_reference", "file_reference", "list.file_reference"]);
function isReferenceColumn(column: ProductFieldColumn) {
  return column.kind === "metafield" && REFERENCE_TYPES.has(column.type ?? "");
}
function referenceIds(type: string | undefined, value: string | null): string[] {
  if (!value) return [];
  if (!type || !REFERENCE_TYPES.has(type)) throw new Error("Unsupported reference type.");
  const parsed: unknown = type.startsWith("list.") ? JSON.parse(value) : [value];
  const pattern = type.endsWith("metaobject_reference") ? /^gid:\/\/shopify\/Metaobject\/\d+$/ : /^gid:\/\/shopify\/(GenericFile|MediaImage|Video)\/\d+$/;
  if (!Array.isArray(parsed) || parsed.length > 128 || !parsed.every(id => typeof id === "string" && pattern.test(id)) || new Set(parsed).size !== parsed.length) throw new Error("Invalid or unsupported reference ID(s).");
  return parsed;
}
type ReferenceOption = { id: string; label: string; detail: string };
type ReferencePickerResult = { requestKey: string; options: ReferenceOption[]; nextCursor: string | null; error: string };
const FILE_REFERENCE_SELECTION = `... on File { id alt fileStatus } ... on GenericFile { url } ... on MediaImage { image { url } } ... on Video { sources { url } }`;
function referenceOption(node: any): ReferenceOption | null {
  if (!node?.id) return null;
  if (node.__typename === "Metaobject") return { id: node.id, label: node.displayName || node.handle || node.id, detail: node.handle || "" };
  if (!["GenericFile", "MediaImage", "Video"].includes(node.__typename)) return null;
  const url = node.url || node.image?.url || node.sources?.[0]?.url || "";
  let filename = "";
  try { filename = decodeURIComponent(new URL(url).pathname.split("/").pop() || ""); } catch { /* no file URL */ }
  return { id: node.id, label: filename || node.alt || node.id, detail: node.__typename };
}
function fileMatchesDefinition(node: any, validations: any[]): boolean {
  if (node.fileStatus !== "READY" || !["GenericFile", "MediaImage", "Video"].includes(node.__typename)) return false;
  const rule = validations?.find(v => v.name === "file_type_options");
  if (!rule) return true;
  const allowed = JSON.parse(rule.value);
  if (!Array.isArray(allowed)) throw new Error("Unsupported file validation.");
  const kind = node.__typename === "MediaImage" ? "image" : node.__typename === "Video" ? "video" : "genericfile";
  return allowed.some((v: unknown) => typeof v === "string" && (v.toLowerCase().replace(/[ _-]/g, "") === kind || (kind === "genericfile" && ["file", "generic", "other"].includes(v.toLowerCase()))));
}
// V2.2: product edits are keyed by the actual owner, not the visible SKU row.
const MAX_PRODUCT_CHANGES = 500;
const META_SIMPLE_TYPES = new Set(["single_line_text_field", "multi_line_text_field", "number_integer", "number_decimal", "boolean", "date", "date_time", "url", "color", "id"]);
const META_JSON_TYPES = new Set(["json", "dimension", "weight", "volume", "money", "rating", "rich_text_field", "link"]);
function getFieldChoices(validations: any): string[] | undefined {
  const choice = Array.isArray(validations) ? validations.find((v: any) => v.name === "choices") : undefined;
  if (!choice) return undefined;
  try { const parsed = JSON.parse(choice.value); return Array.isArray(parsed) && parsed.every(v => typeof v === "string") ? parsed : undefined; } catch { return undefined; }
}
function isJsonField(type?: string) {
  return !!type && (META_JSON_TYPES.has(type) || (type.startsWith("list.") && (META_SIMPLE_TYPES.has(type.slice(5)) || META_JSON_TYPES.has(type.slice(5)))));
}
function isEditableProductColumn(column: ProductFieldColumn) {
  if (column.kind === "standard") return ALL_STANDARD_COLUMNS.some(c => c.id === column.id);
  return !!column.type && (META_SIMPLE_TYPES.has(column.type) || isJsonField(column.type) || isReferenceColumn(column)) &&
    !column.namespace?.startsWith("app--") && !column.namespace?.startsWith("$app") &&
    (!column.adminAccess || ["MERCHANT_READ_WRITE", "PUBLIC_READ_WRITE"].includes(column.adminAccess));
}
function productValueError(column: ProductFieldColumn, value: string): string {
  const v = value.trim();
  if (value.length > 100000) return "Value is too long (100,000 character limit).";
  if (column.kind === "standard") {
    if (column.id === "title" && !v) return "Title is required.";
    if (column.id === "handle" && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v)) return "Use lowercase letters, numbers and hyphens.";
    if (column.id === "status" && !["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"].includes(v)) return "Invalid product status.";
    if (column.id === "price" || column.id === "compareAtPrice") {
      if (column.id === "compareAtPrice" && v === "") return "Clearing compare-at price is not enabled in this version.";
      if (!/^\d+(?:\.\d{1,4})?$/.test(v) || !Number.isFinite(Number(v))) return "Enter a non-negative price without a currency symbol.";
    }
    return "";
  }
  if (!v) return "Blank metafields are not saved; deletion is not enabled.";
  if (isReferenceColumn(column)) {
    try { if (!referenceIds(column.type, value).length) return "Choose at least one reference; clearing is not enabled."; }
    catch (error) { return error instanceof Error ? error.message : "Invalid reference."; }
    return "";
  }
  if (column.choices && column.type === "single_line_text_field" && !column.choices.includes(value)) return "Choose an allowed value.";
  if (column.type === "single_line_text_field" && /[\r\n]/.test(value)) return "Use one line only.";
  if (column.type === "number_integer" && !/^-?\d+$/.test(v)) return "Enter a whole number.";
  if (column.type === "number_decimal" && !/^-?\d+(?:\.\d+)?$/.test(v)) return "Enter a decimal number.";
  if (column.type === "boolean" && !["true", "false"].includes(v)) return "Choose true or false.";
  if (column.type === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return "Use YYYY-MM-DD.";
  if (column.type === "color" && !/^#[0-9a-f]{6}$/i.test(v)) return "Use a hex color, e.g. #FF0000.";
  if (isJsonField(column.type)) {
    try { const parsed = JSON.parse(value); if (column.type?.startsWith("list.") && !Array.isArray(parsed)) return "Enter a JSON array."; }
    catch { return "Enter valid JSON."; }
  }
  return ""; // Shopify enforces the definition's remaining validation rules.
}
type ProductDraft = { ownerId: string; column: ProductFieldColumn; base: ProductFieldValue; value: string };
type ProductSaveResult = {
  applied: { key: string; field: ProductFieldValue }[];
  failed: { keys: string[]; message: string }[];
};
function standardFieldValue(column: ProductFieldColumn, raw: any): string | null {
  const value = column.id === "seoTitle" ? raw?.title : column.id === "seoDescription" ? raw?.description : raw;
  return value == null ? null : Array.isArray(value) ? value.join(", ") : String(value);
}
function productInputValue(column: ProductFieldColumn, value: string): any {
  if (column.id === "tags") return [...new Set(value.split(",").map(t => t.trim()).filter(Boolean))];
  if (["price", "compareAtPrice", "handle", "status"].includes(column.id)) return value.trim();
  return value;
}
// Excel TSV: preserve empty rows, tabs, CRLF and quoted multiline cells.
function parseProductPaste(text: string): string[][] {
  const result: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else cell += c;
    } else if (c === "\t") { row.push(cell); cell = ""; closed = false; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      result.push([...row, cell]); row = []; cell = ""; closed = false;
    } else if (closed) throw new Error("Unexpected text after a quoted Excel cell.");
    else if (c === '"' && cell === "") quoted = true;
    else cell += c;
  }
  if (quoted) throw new Error("Unclosed quoted Excel cell.");
  if (cell !== "" || closed || row.length || !result.length) result.push([...row, cell]);
  return result;
}

type ExcelEntry<T> = { row: T; value: string };
function matchExcelPaste<T extends { sku: string }>(cells: string[][], rows: T[], start: number, incompleteSearch: boolean) {
  if (!cells.length || cells.length > 501) throw new Error("Paste up to 500 data rows at a time.");
  const width = Math.max(...cells.map(line => line.length));
  if (width > 2) throw new Error("Copy one value column, or exactly two columns: SKU and value.");
  const entries: ExcelEntry<T>[] = [];
  let skipped = 0;
  if (width === 1) {
    if (cells.length > 500) throw new Error("Paste up to 500 data rows at a time.");
    if (incompleteSearch && cells.length > 1) throw new Error("Some searched SKUs were missing or duplicated. Paste SKU + value to avoid shifting rows.");
    if (start < 0 || start + cells.length > rows.length) throw new Error("More pasted rows than available table rows. Check the starting cell and SKU list.");
    cells.forEach((line, index) => {
      if (line[0].trim() === "") { skipped++; return; }
      entries.push({ row: rows[start + index], value: line[0] });
    });
    return { entries, skipped, mode: "row order" };
  }
  const bySku = new Map<string, T>();
  const ambiguous = new Set<string>();
  for (const row of rows) {
    if (bySku.has(row.sku)) ambiguous.add(row.sku);
    bySku.set(row.sku, row);
  }
  const seen = new Set<string>();
  const data = cells[0][0]?.trim().toLowerCase() === "sku" && !bySku.has(cells[0][0].trim()) && cells.length > 1 ? cells.slice(1) : cells;
  if (data.length > 500) throw new Error("Paste up to 500 data rows at a time.");
  for (const line of data) {
    if (line.every(value => value.trim() === "")) { skipped++; continue; }
    if (line.length !== 2) throw new Error("Every nonempty row must contain SKU and value.");
    const sku = line[0].trim();
    if (!sku || !bySku.has(sku) || ambiguous.has(sku)) throw new Error(`SKU ${sku || "(blank)"} is missing or ambiguous in the current table. Nothing was pasted.`);
    if (seen.has(sku)) throw new Error(`Duplicate SKU in clipboard: ${sku}. Nothing was pasted.`);
    seen.add(sku);
    if (line[1].trim() === "") { skipped++; continue; }
    entries.push({ row: bySku.get(sku)!, value: line[1] });
  }
  return { entries, skipped, mode: "SKU match" };
}

type ActionResult = {
  ok: boolean;
  rows: InventoryRow[];
  notFound: string[];
  duplicateSkus: string[];
  searched: number;
  error: string;
  searchKey: string;
};

type SaveChange = {
  cellKey: string;
  sku: string;
  inventoryItemId: string;
  locationId: string;
  fromQuantity: number;
  toQuantity: number;
};

type SaveAppliedChange = {
  cellKey: string;
  newQuantity: number;
};

type SaveFailedChange = {
  cellKeys: string[];
  message: string;
  code?: string;
};

type SaveResult = {
  ok: boolean;
  operationId: string;
  applied: SaveAppliedChange[];
  failed: SaveFailedChange[];
  error: string;
  productResult?: ProductSaveResult;
  requestKey?: string;
};

type SaveBatch = { inventory: SaveChange[]; product: ProductDraft[] };
type SaveJob = { id: string; batches: SaveBatch[]; results: SaveResult[] };
function buildSaveBatches(inventory: SaveChange[], product: ProductDraft[]): SaveBatch[] {
  const result: SaveBatch[] = chunkArray(inventory, 250).map(group => ({ inventory: group, product: [] }));
  const metafields = product.filter(d => d.column.kind === "metafield");
  // Group by column so definition checks are reused, at most 25 fields per mutation.
  const metaByColumn = new Map<string, ProductDraft[]>();
  for (const d of metafields) metaByColumn.set(d.column.id, [...(metaByColumn.get(d.column.id) ?? []), d]);
  for (const group of metaByColumn.values()) {
    let batch: ProductDraft[] = []; let bytes = 0;
    for (const d of group) {
      const size = JSON.stringify(d).length;
      if (batch.length && (batch.length >= 25 || bytes + size > 1000000)) { result.push({ inventory: [], product: batch }); batch = []; bytes = 0; }
      batch.push(d); bytes += size;
    }
    if (batch.length) result.push({ inventory: [], product: batch });
  }
  const byOwner = new Map<string, ProductDraft[]>();
  for (const d of product.filter(d => d.column.kind === "standard")) byOwner.set(d.ownerId, [...(byOwner.get(d.ownerId) ?? []), d]);
  let owners: ProductDraft[] = []; let ownerCount = 0; let bytes = 0;
  for (const group of byOwner.values()) {
    const size = JSON.stringify(group).length;
    if (owners.length && (ownerCount >= 5 || bytes + size > 1000000)) { result.push({ inventory: [], product: owners }); owners = []; ownerCount = 0; bytes = 0; }
    owners.push(...group); ownerCount++; bytes += size;
  }
  if (owners.length) result.push({ inventory: [], product: owners });
  return result;
}

type ActivateResult = {
  ok: boolean;
  operationId: string;
  cellKey: string;
  newQuantity: number;
  error: string;
};


type BulkActivateTarget = { cellKey: string; inventoryItemId: string; sku: string };
type BulkActivateResult = {
  requestKey: string;
  applied: SaveAppliedChange[];
  failed: { sku: string; message: string }[];
  error: string;
};
type BulkActivateJob = {
  id: string; locationId: string; locationName: string;
  targets: BulkActivateTarget[]; done: number; succeeded: number;
  failed: { sku: string; message: string }[];
};

// 10 items per request: one click can start all batches.
const ACTIVATE_BATCH_SIZE = 10;

type DragFillState = {
  locationId: string;
  startRow: number;
  endRow: number;
  value: string;
};


/**
 * 一行一个 SKU。
 *
 * 自动：
 * - trim
 * - 删除空行
 * - 去重
 */
function parseSkus(value: string) {
  const skus = value
    .split(/\r?\n/)
    .map((sku) => sku.trim())
    .filter(Boolean);

  return [...new Set(skus)];
}


/**
 * Shopify Search Syntax 转义。
 */
function escapeSearchValue(value: string) {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/([:()])/g, "\\$1");
}


function chunkArray<T>(items: T[], size: number) {
  const chunks: T[][] = [];

  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }

  return chunks;
}


function createCellKey(
  variantId: string,
  locationId: string,
) {
  return `${variantId}::${locationId}`;
}


function isValidInventoryValue(value: string) {
  if (!/^-?\d+$/.test(value.trim())) {
    return false;
  }

  const number = Number(value);

  return Number.isSafeInteger(number);
}




/**
 * 页面打开时读取店铺所有 Active Locations。
 */
export const loader = async ({
  request,
}: LoaderFunctionArgs) => {
  const { admin } =
    await authenticate.admin(request);

  /**
   * 读取原有仓库配置
   */
  const response = await admin.graphql(
    `#graphql
      query GetLocations {
        locations(first: 100) {
          nodes {
            id
            name
            isActive
          }
        }
      }
    `,
  );

  const responseJson = await response.json();

  const locations =
    responseJson.data?.locations?.nodes ?? [];

  /**
   * 动态读取 Metafield Definitions
   * 支持分页，避免漏掉字段。
   */
  const getMetafieldDefinitions = async (
    ownerType: "PRODUCT" | "PRODUCTVARIANT",
  ) => {
    const definitions: any[] = [];

    let cursor: string | null = null;
    let hasNextPage = true;

    while (hasNextPage) {
      const result = await admin.graphql(
        `#graphql
          query GetMetafieldDefinitions(
            $ownerType: MetafieldOwnerType!
            $cursor: String
          ) {
            metafieldDefinitions(
              first: 100
              after: $cursor
              ownerType: $ownerType
            ) {
              nodes {
                id
                name
                namespace
                key
                ownerType
                description
                pinnedPosition

                type {
                  name
                }

                validations {
                  name
                  value
                }

                access {
                  admin
                }
              }

              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }
        `,
        {
          variables: {
            ownerType,
            cursor,
          },
        },
      );

      const json = await result.json();

      if (json.errors?.length) {
        throw new Error(
          json.errors
            .map((error: any) => error.message)
            .join("; "),
        );
      }

      const connection =
        json.data?.metafieldDefinitions;

      if (!connection) {
        throw new Error(
          "Unable to load metafield definitions.",
        );
      }

      definitions.push(
        ...connection.nodes,
      );

      hasNextPage =
        connection.pageInfo.hasNextPage;

      cursor =
        connection.pageInfo.endCursor;

      if (hasNextPage && !cursor) {
        throw new Error(
          "Invalid metafield pagination cursor.",
        );
      }
    }

    return definitions.sort((a, b) => {
      const aPosition =
        a.pinnedPosition ?? 9999;

      const bPosition =
        b.pinnedPosition ?? 9999;

      return (
        aPosition - bPosition ||
        a.name.localeCompare(b.name)
      );
    });
  };

  let productMetafields: any[] = [];
  let variantMetafields: any[] = [];
  let metafieldError = "";

  try {
    productMetafields =
      await getMetafieldDefinitions("PRODUCT");

    variantMetafields =
      await getMetafieldDefinitions("PRODUCTVARIANT");
  } catch (error) {
    metafieldError =
      error instanceof Error
        ? error.message
        : "Unable to load metafields.";
  }

  return {
    locations,
    productMetafields,
    variantMetafields,
    metafieldError,
  };
};


/**
 * 批量 SKU Search + Inventory Save
 */
async function saveProductChanges(admin: Awaited<ReturnType<typeof authenticate.admin>>["admin"], raw: string): Promise<ProductSaveResult> {
  const result: ProductSaveResult = { applied: [], failed: [] };
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  const query = async (document: string, variables: Record<string, any>) => {
    const response = await admin.graphql(document, { variables });
    const json: any = await response.json();
    if (!response.ok || json.errors?.length || !json.data) throw new Error(json.errors?.map((e: any) => e.message).join("; ") || "Shopify request failed.");
    return json.data;
  };
  const fail = (group: ProductDraft[], error: unknown) => result.failed.push({ keys: group.map(d => productFieldKey(d.ownerId, d.column.id)), message: errorText(error) });
  const payloadCheck = (payload: any) => {
    if (!payload || !Array.isArray(payload.userErrors)) throw new Error("Shopify did not confirm the write. Re-search before retrying.");
    if (payload.userErrors.length) throw new Error(payload.userErrors.map((e: any) => `${e.field?.join(".") || "Field"}: ${e.message}`).join("; "));
    return payload;
  };
  let changes: ProductDraft[] = [];
  try {
    if (raw.length > 2000000) throw new Error("Product changes are too large. Save fewer fields at a time.");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > MAX_PRODUCT_CHANGES) throw new Error(`Save at most ${MAX_PRODUCT_CHANGES} product field changes at once.`);
    const keys = new Set<string>();
    for (const d of parsed) {
      if (!d || typeof d !== "object" || typeof d.ownerId !== "string" || !d.column || typeof d.value !== "string" || !d.base ||
          !(d.base.value === null || typeof d.base.value === "string") || !(d.base.compareDigest === null || typeof d.base.compareDigest === "string")) throw new Error("Invalid product change payload.");
      let column: ProductFieldColumn;
      if (d.column.kind === "standard") {
        const known = ALL_STANDARD_COLUMNS.find(c => c.id === d.column.id);
        if (!known) throw new Error("Unknown product field.");
        column = known;
      } else {
        const c = d.column;
        if (c.kind !== "metafield" || !["PRODUCT", "PRODUCTVARIANT"].includes(c.ownerType) ||
            typeof c.namespace !== "string" || typeof c.key !== "string" || !c.namespace || !c.key ||
            c.namespace.length > 255 || c.key.length > 255 || c.id !== `${c.ownerType}:${c.namespace}.${c.key}` || typeof c.type !== "string") throw new Error("Invalid metafield selection.");
        column = { id: c.id, label: c.id, kind: "metafield", ownerType: c.ownerType, namespace: c.namespace, key: c.key, type: c.type };
        if (d.base.value !== null && !d.base.compareDigest) throw new Error("Missing metafield compareDigest. Re-search before saving.");
      }
      const ownerName = column.ownerType === "PRODUCT" ? "Product" : "ProductVariant";
      if (!new RegExp(`^gid://shopify/${ownerName}/[0-9]+$`).test(d.ownerId) || !isEditableProductColumn(column)) throw new Error("Invalid owner or read-only field.");
      const key = productFieldKey(d.ownerId, column.id);
      if (keys.has(key)) throw new Error("Duplicate product change.");
      keys.add(key);
      const invalid = productValueError(column, d.value);
      if (invalid) throw new Error(`${column.label}: ${invalid}`);
      if (d.value !== (d.base.value ?? "")) changes.push({ ownerId: d.ownerId, column, base: d.base, value: d.value });
    }
  } catch (error) { result.failed.push({ keys: [], message: errorText(error) }); return result; }

  // Verify the current definitions on the server before accepting metafield writes.
  const metaGroups = new Map<string, ProductDraft[]>();
  const standardGroups = new Map<string, ProductDraft[]>();
  for (const change of changes) {
    const map = change.column.kind === "metafield" ? metaGroups : standardGroups;
    const key = change.column.kind === "metafield" ? change.column.id : change.ownerId;
    map.set(key, [...(map.get(key) ?? []), change]);
  }
  const validMeta: ProductDraft[] = [];
  for (const group of metaGroups.values()) {
    try {
      const c = group[0].column;
      const data = await query(`#graphql
        query VerifyProductFieldDefinition($identifier: MetafieldDefinitionIdentifierInput!) {
          metafieldDefinition(identifier: $identifier) { id name namespace key ownerType type { name } validations { name value } access { admin } }
        }`, { identifier: { ownerType: c.ownerType, namespace: c.namespace, key: c.key } });
      if (!data.metafieldDefinition) throw new Error("Metafield definition no longer exists.");
      const verified = definitionToColumn(data.metafieldDefinition, c.ownerType);
      if (verified.id !== c.id || verified.type !== c.type || !isEditableProductColumn(verified)) throw new Error("Metafield definition changed or is read-only.");
      let validReferenceIds: Set<string> | null = null;
      if (isReferenceColumn(verified)) {
        const ids = group.flatMap(d => referenceIds(verified.type, d.value));
        const nodes = await resolveReferenceNodes(admin, ids);
        const validations = data.metafieldDefinition.validations ?? [];
        const meta = verified.type!.endsWith("metaobject_reference");
        const type = meta ? await referenceMetaobjectType(admin, validations) : "";
        validReferenceIds = new Set(nodes.filter(n => meta ? n.__typename === "Metaobject" && n.type === type : fileMatchesDefinition(n, validations)).map(n => n.id));
      }
      for (const d of group) {
        const invalid = productValueError(verified, d.value);
        if (invalid) fail([d], invalid);
        else if (validReferenceIds && referenceIds(verified.type, d.value).some(id => !validReferenceIds!.has(id))) fail([d], "Reference no longer exists or is not allowed by the field definition.");
        else validMeta.push({ ...d, column: verified });
      }
    } catch (error) { fail(group, error); }
  }
  // Shopify metafieldsSet is atomic per batch; the digest also protects fields created after loading.
  for (const batch of chunkArray(validMeta, 25)) {
    try {
      const data = await query(`#graphql
        mutation SaveSelectedMetafields($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields { namespace key value compareDigest owner { ... on Product { id } ... on ProductVariant { id } } }
            userErrors { field message code }
          }
        }`, { metafields: batch.map(d => ({ ownerId: d.ownerId, namespace: d.column.namespace, key: d.column.key, type: d.column.type, value: d.value, compareDigest: d.base.compareDigest })) });
      const payload = payloadCheck(data.metafieldsSet);
      for (const d of batch) {
        const field = payload.metafields?.find((m: any) => m.owner?.id === d.ownerId && m.namespace === d.column.namespace && m.key === d.column.key);
        if (typeof field?.value !== "string" || !field.compareDigest) fail([d], "Write result could not be verified. Re-search before retrying.");
        else result.applied.push({ key: productFieldKey(d.ownerId, d.column.id), field: { value: field.value, compareDigest: field.compareDigest } });
      }
    } catch (error) { fail(batch, error); }
  }
  // Standard product fields have no atomic compare-and-set API. Re-read immediately before writing.
  // Group changes by actual Product/Variant ID to avoid duplicate writes from shared SKU rows.
  for (const group of standardGroups.values()) {
    try {
      const ownerId = group[0].ownerId;
      const isProduct = group[0].column.ownerType === "PRODUCT";
      const graphType = isProduct ? "Product" : "ProductVariant";
      const selections = group.map((d, i) => `f${i}: ${STANDARD_FIELD_SELECTIONS[d.column.id]}`).join("\n");
      const needsSeo = group.some(d => ["seoTitle", "seoDescription"].includes(d.column.id));
      const current = await query(`query VerifyStandardFields($id: ID!) { node(id: $id) { id ... on ${graphType} { ${selections} ${isProduct ? (needsSeo ? "seo { title description }" : "") : "product { id }"} } } }`, { id: ownerId });
      const node = current.node;
      if (node?.id !== ownerId) throw new Error("Product or variant no longer exists.");
      if (group.some((d, i) => standardFieldValue(d.column, node[`f${i}`]) !== d.base.value)) throw new Error("Product fields changed after loading. Discard these drafts and re-search before saving.");
      const input: Record<string, any> = { id: ownerId };
      const seo: Record<string, any> = needsSeo ? { title: node.seo?.title ?? null, description: node.seo?.description ?? null } : {};
      for (const d of group) {
        if (d.column.id === "seoTitle") seo.title = d.value;
        else if (d.column.id === "seoDescription") seo.description = d.value;
        else input[d.column.id] = productInputValue(d.column, d.value);
        if (d.column.id === "handle") input.redirectNewHandle = true;
      }
      if (needsSeo) input.seo = seo;
      let updated: any;
      if (isProduct) {
        const data = await query(`mutation SaveSelectedProduct($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id ${selections} } userErrors { field message } } }`, { product: input });
        updated = payloadCheck(data.productUpdate).product;
      } else {
        if (!node.product?.id) throw new Error("Parent product not found.");
        const data = await query(`mutation SaveSelectedVariant($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: false) { productVariants { id ${selections} } userErrors { field message } } }`, { productId: node.product.id, variants: [input] });
        updated = payloadCheck(data.productVariantsBulkUpdate).productVariants?.find((v: any) => v.id === ownerId);
      }
      if (updated?.id !== ownerId) throw new Error("Write result could not be verified. Re-search before retrying.");
      group.forEach((d, i) => {
        if (!Object.prototype.hasOwnProperty.call(updated, `f${i}`)) fail([d], "Updated field missing in response. Re-search before retrying.");
        else result.applied.push({ key: productFieldKey(d.ownerId, d.column.id), field: { value: standardFieldValue(d.column, updated[`f${i}`]), compareDigest: null } });
      });
    } catch (error) { fail(group, error); }
  }
  return result;
}

async function getReferenceDefinition(admin: Awaited<ReturnType<typeof authenticate.admin>>["admin"], column: ProductFieldColumn) {
  const response = await admin.graphql(`#graphql
    query ReferenceDefinition($identifier: MetafieldDefinitionIdentifierInput!) {
      metafieldDefinition(identifier: $identifier) { id name namespace key ownerType type { name } validations { name value } access { admin } }
    }`, { variables: { identifier: { ownerType: column.ownerType, namespace: column.namespace, key: column.key } } });
  const json = await response.json();
  if (!response.ok || json.errors?.length || !json.data?.metafieldDefinition) throw new Error(json.errors?.map((e: any) => e.message).join("; ") || "Reference definition not found.");
  const definition = json.data.metafieldDefinition;
  const verified = definitionToColumn(definition, column.ownerType);
  if (verified.id !== column.id || verified.type !== column.type || !isEditableProductColumn(verified) || !isReferenceColumn(verified)) throw new Error("Reference field is no longer editable.");
  return definition;
}
async function referenceMetaobjectType(admin: Awaited<ReturnType<typeof authenticate.admin>>["admin"], validations: any[]) {
  const id = validations.find(v => v.name === "metaobject_definition_id")?.value;
  const type = validations.find(v => v.name === "metaobject_definition_type")?.value;
  if (typeof id === "string" && /^gid:\/\/shopify\/MetaobjectDefinition\/\d+$/.test(id)) {
    const response = await admin.graphql(`#graphql query ReferenceTargetType($id: ID!) { metaobjectDefinition(id: $id) { id type } }`, { variables: { id } });
    const json = await response.json();
    if (!response.ok || json.errors?.length || !json.data?.metaobjectDefinition?.type) throw new Error("Unable to read the linked metaobject definition.");
    return String(json.data.metaobjectDefinition.type);
  }
  if (typeof type === "string" && type.length) return type;
  throw new Error("This field does not specify a single supported metaobject definition.");
}
async function resolveReferenceNodes(admin: Awaited<ReturnType<typeof authenticate.admin>>["admin"], ids: string[]) {
  const nodes: any[] = [];
  for (const batch of chunkArray([...new Set(ids)], 50)) {
    const response = await admin.graphql(`query ResolveReferences($ids: [ID!]!) { nodes(ids: $ids) { id __typename ... on Metaobject { displayName handle type } ${FILE_REFERENCE_SELECTION} } }`, { variables: { ids: batch } });
    const json = await response.json();
    if (!response.ok || json.errors?.length || !Array.isArray(json.data?.nodes)) throw new Error(json.errors?.map((e: any) => e.message).join("; ") || "Unable to resolve references.");
    nodes.push(...json.data.nodes.filter(Boolean));
  }
  return nodes;
}

export const action = async ({
  request,
}: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const formData = await request.formData();

  const intent = String(
    formData.get("intent") ?? "",
  );

  const emptyResult: ActionResult = {
    ok: true,
    rows: [],
    notFound: [],
    duplicateSkus: [],
    searched: 0,
    error: "",
    searchKey: "",
  };

  if (intent === "list_reference_options") {
    const requestKey = String(formData.get("requestKey") ?? "");
    try {
      const c = JSON.parse(String(formData.get("column") ?? "null"));
      const cursor = String(formData.get("cursor") ?? "") || null;
      const search = String(formData.get("search") ?? "").trim();
      if (!c || !["PRODUCT", "PRODUCTVARIANT"].includes(c.ownerType) || typeof c.namespace !== "string" || typeof c.key !== "string" || c.id !== `${c.ownerType}:${c.namespace}.${c.key}` || !isReferenceColumn(c) || search.length > 150 || (cursor?.length ?? 0) > 2000) throw new Error("Invalid reference picker request.");
      const definition = await getReferenceDefinition(admin, c);
      const validations = definition.validations ?? [];
      const meta = c.type.endsWith("metaobject_reference");
      // Shopify's documented search syntax; quoted terms prevent filter injection.
      const filter = search ? `${meta ? "display_name" : "filename"}:${JSON.stringify(search)}` : null;
      const response = meta ? await admin.graphql(`#graphql
        query ReferenceMetaobjects($type: String!, $cursor: String, $filter: String) {
          metaobjects(type: $type, first: 50, after: $cursor, query: $filter) { nodes { id __typename displayName handle } pageInfo { hasNextPage endCursor } }
        }`, { variables: { type: await referenceMetaobjectType(admin, validations), cursor, filter } }) : await admin.graphql(`
        query ReferenceFiles($cursor: String, $filter: String) {
          files(first: 50, after: $cursor, query: $filter) { nodes { __typename ${FILE_REFERENCE_SELECTION} } pageInfo { hasNextPage endCursor } }
        }`, { variables: { cursor, filter } });
      const json = await response.json();
      const connection = meta ? json.data?.metaobjects : json.data?.files;
      if (!response.ok || json.errors?.length || !Array.isArray(connection?.nodes)) throw new Error(json.errors?.map((e: any) => e.message).join("; ") || "Unable to load reference options.");
      const options = connection.nodes.filter((n: any) => meta || fileMatchesDefinition(n, validations)).map(referenceOption).filter(Boolean) as ReferenceOption[];
      return { requestKey, options, nextCursor: connection.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null, error: "" } satisfies ReferencePickerResult;
    } catch (error) {
      return { requestKey, options: [], nextCursor: null, error: error instanceof Error ? error.message : "Unable to load references." } satisfies ReferencePickerResult;
    }
  }

  // Bulk activate one location across the loaded SKUs. Never set quantities.
  if (intent === "activate_bulk") {
    const requestKey = String(formData.get("requestKey") ?? "");
    const locationId = String(formData.get("locationId") ?? "");
    const applied: SaveAppliedChange[] = [];
    const failed: BulkActivateResult["failed"] = [];
    const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
    try {
      const raw: unknown = JSON.parse(String(formData.get("targets") ?? "[]"));
      if (!/^[a-f0-9-]{36}:[0-9]+$/i.test(requestKey) ||
          !/^gid:\/\/shopify\/Location\/\d+$/.test(locationId) ||
          !Array.isArray(raw) || raw.length === 0 || raw.length > ACTIVATE_BATCH_SIZE ||
          !raw.every((t) => t && typeof t.sku === "string" &&
            typeof t.cellKey === "string" && t.cellKey.endsWith(`::${locationId}`) &&
            typeof t.inventoryItemId === "string" && /^gid:\/\/shopify\/InventoryItem\/\d+$/.test(t.inventoryItemId)) ||
          new Set(raw.map((t) => t.inventoryItemId)).size !== raw.length) {
        throw new Error("Invalid bulk activation request.");
      }
      const targets = raw as BulkActivateTarget[];
      const check = await admin.graphql(`#graphql
        query CheckBulkActivation($ids: [ID!]!, $locationId: ID!) {
          location(id: $locationId) { id isActive }
          nodes(ids: $ids) {
            id
            ... on InventoryItem {
              tracked
              inventoryLevel(locationId: $locationId, includeInactive: true) {
                isActive
                quantities(names: ["available"]) { name quantity }
              }
            }
          }
        }`, { variables: { ids: targets.map(t => t.inventoryItemId), locationId } });
      const checkJson = await check.json();
      if (!check.ok || checkJson.errors?.length || !Array.isArray(checkJson.data?.nodes)) {
        throw new Error(checkJson.errors?.map((e: any) => e.message).join("; ") || "Unable to verify inventory levels.");
      }
      if (!checkJson.data?.location?.isActive) throw new Error("Location is not active or accessible.");
      const items = new Map<string, any>(checkJson.data.nodes.filter(Boolean).map((n: any) => [n.id, n]));
      for (const target of targets) {
        try {
          const item = items.get(target.inventoryItemId);
          if (!item) throw new Error("Inventory item not found.");
          if (!item.tracked) throw new Error("Inventory tracking is disabled for this item.");
          if (item.inventoryLevel?.isActive) {
            const quantity = item.inventoryLevel.quantities?.find((q: any) => q.name === "available")?.quantity;
            if (typeof quantity !== "number") throw new Error("Active inventory quantity could not be read.");
            applied.push({ cellKey: target.cellKey, newQuantity: quantity });
            continue;
          }
          const response = await admin.graphql(`#graphql
            mutation BulkActivateOne($inventoryItemId: ID!, $locationId: ID!, $idempotencyKey: String!) {
              inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId)
                @idempotent(key: $idempotencyKey) {
                inventoryLevel { id isActive quantities(names: ["available"]) { name quantity } }
                userErrors { field message }
              }
            }`, { variables: { inventoryItemId: target.inventoryItemId, locationId,
              idempotencyKey: `${requestKey}-${target.inventoryItemId.split("/").pop()}` } });
          const json = await response.json();
          const payload = json.data?.inventoryActivate;
          const errors = [...(json.errors ?? []), ...(payload?.userErrors ?? [])];
          if (!response.ok || errors.length) throw new Error(errors.map((e: any) => e.message).join("; ") || "Activation request failed.");
          const quantity = payload?.inventoryLevel?.quantities?.find((q: any) => q.name === "available")?.quantity;
          if (!payload?.inventoryLevel?.isActive || typeof quantity !== "number") {
            throw new Error("Activation could not be verified. Search again before retrying.");
          }
          applied.push({ cellKey: target.cellKey, newQuantity: quantity });
        } catch (error) {
          failed.push({ sku: target.sku, message: messageOf(error) });
        }
      }
      return { requestKey, applied, failed, error: "" } satisfies BulkActivateResult;
    } catch (error) {
      return { requestKey, applied, failed, error: messageOf(error) } satisfies BulkActivateResult;
    }
  }

  // Read only the selected product/variant fields. Save uses a separate action branch.
  if (intent === "load_product_fields") {
    const requestKey = String(formData.get("requestKey") ?? "");
    const values: Record<string, ProductFieldValue> = {};
    try {
      const rawColumns: unknown = JSON.parse(String(formData.get("columns") ?? "[]"));
      const rawProducts: unknown = JSON.parse(String(formData.get("productIds") ?? "[]"));
      const rawVariants: unknown = JSON.parse(String(formData.get("variantIds") ?? "[]"));
      if (!Array.isArray(rawColumns) || rawColumns.length > 30 ||
          !Array.isArray(rawProducts) || rawProducts.length > 500 ||
          !Array.isArray(rawVariants) || rawVariants.length > 500) {
        throw new Error("Select at most 30 product fields and search at most 500 SKUs.");
      }
      const validIds = (ids: unknown[], type: string) => {
        if (!ids.every((id) => typeof id === "string" &&
          new RegExp(`^gid://shopify/${type}/[0-9]+$`).test(id))) {
          throw new Error("Invalid Shopify resource ID.");
        }
        return [...new Set(ids as string[])];
      };
      const productIds = validIds(rawProducts, "Product");
      const variantIds = validIds(rawVariants, "ProductVariant");
      const columns: ProductFieldColumn[] = rawColumns.map((raw: any) => {
        if (!raw || typeof raw !== "object") throw new Error("Invalid field.");
        if (raw.kind === "standard") {
          const standard = STANDARD_PRODUCT_COLUMNS.find((c) => c.id === raw.id);
          if (!standard) throw new Error("Unsupported product field.");
          return standard;
        }
        if (raw.kind !== "metafield" ||
            !["PRODUCT", "PRODUCTVARIANT"].includes(raw.ownerType) ||
            typeof raw.namespace !== "string" || !raw.namespace || raw.namespace.length > 255 ||
            typeof raw.key !== "string" || !raw.key || raw.key.length > 255 ||
            raw.id !== `${raw.ownerType}:${raw.namespace}.${raw.key}`) {
          throw new Error("Invalid metafield selection.");
        }
        return { id: raw.id, label: raw.id, kind: "metafield", ownerType: raw.ownerType,
          namespace: raw.namespace, key: raw.key, type: REFERENCE_TYPES.has(raw.type) ? raw.type : undefined } as ProductFieldColumn;
      });

      for (const ownerType of ["PRODUCT", "PRODUCTVARIANT"] as const) {
        const ids = ownerType === "PRODUCT" ? productIds : variantIds;
        const ownerColumns = columns.filter((c) => c.ownerType === ownerType);
        const graphqlType = ownerType === "PRODUCT" ? "Product" : "ProductVariant";
        for (const group of chunkArray(ownerColumns, 10)) {
          // Aliases keep namespace/key pairs unambiguous. JSON.stringify escapes literals.
          const selections = group.map((c, i) => c.kind === "standard"
            ? `f${i}: ${STANDARD_FIELD_SELECTIONS[c.id]}`
            : `f${i}: metafield(namespace: ${JSON.stringify(c.namespace)}, key: ${JSON.stringify(c.key)}) { value compareDigest }`
          ).join("\n");
          for (const batch of chunkArray(ids, 20)) {
            const result = await admin.graphql(
              `query ReadSelectedProductFields($ids: [ID!]!) {
                nodes(ids: $ids) {
                  id
                  ... on ${graphqlType} { ${selections} }
                }
              }`,
              { variables: { ids: batch } },
            );
            const json = await result.json();
            if (!result.ok || json.errors?.length) {
              throw new Error(json.errors?.map((e: any) => e.message).join("; ") || "Product field request failed.");
            }
            if (!Array.isArray(json.data?.nodes)) throw new Error("No product data returned.");
            for (const node of json.data.nodes) {
              if (!node?.id) continue;
              group.forEach((c, i) => {
                const raw = node[`f${i}`];
                if (c.kind === "metafield") {
                  values[productFieldKey(node.id, c.id)] = {
                    value: raw?.value ?? null,
                    compareDigest: raw?.compareDigest ?? null,
                  };
                  return;
                }
                const value = c.id === "seoTitle" ? raw?.title :
                  c.id === "seoDescription" ? raw?.description : raw;
                values[productFieldKey(node.id, c.id)] = {
                  value: value == null ? null : Array.isArray(value) ? value.join(", ") : String(value),
                  compareDigest: null,
                };
              });
            }
          }
        }
      }
      const referenceLabels: Record<string, string> = {};
      const ids: string[] = [];
      const refColumns = columns.filter(isReferenceColumn);
      for (const [key, field] of Object.entries(values)) {
        const column = refColumns.find(c => key.endsWith(`::${c.id}`));
        if (column) { try { ids.push(...referenceIds(column.type, field.value)); } catch { /* display unsupported existing value without modifying it */ } }
      }
      if (ids.length) {
        try {
          for (const node of await resolveReferenceNodes(admin, [...new Set(ids)].slice(0, 1000))) {
            const option = referenceOption(node); if (option) referenceLabels[option.id] = option.label;
          }
        } catch (error) { console.warn("Unable to resolve reference labels", error instanceof Error ? error.message : "Unknown error"); }
      }
      return { requestKey, values, referenceLabels, error: "" } satisfies ProductFieldsResult;
    } catch (error) {
      return { requestKey, values, error: error instanceof Error ? error.message : "Unable to read product fields." } satisfies ProductFieldsResult;
    }
  }

  /**
 * =========================
 * ACTIVATE INVENTORY
 * =========================
 */
if (intent === "activate") {
  const operationId =
    globalThis.crypto.randomUUID();

  const inventoryItemId =
    String(
      formData.get("inventoryItemId") ?? "",
    );

  const locationId =
    String(
      formData.get("locationId") ?? "",
    );

  const cellKey =
    String(
      formData.get("cellKey") ?? "",
    );


  /**
   * 基础安全检查。
   */
  if (
    !inventoryItemId.startsWith(
      "gid://shopify/InventoryItem/",
    ) ||
    !locationId.startsWith(
      "gid://shopify/Location/",
    ) ||
    !cellKey
  ) {
    return {
      ok: false,
      operationId,
      cellKey,
      newQuantity: 0,
      error:
        "Invalid inventory item or location.",
    } satisfies ActivateResult;
  }


  try {
    const response =
      await admin.graphql(
`#graphql
  mutation ActivateInventory(
    $inventoryItemId: ID!
    $locationId: ID!
    $idempotencyKey: String!
  ) {
    inventoryActivate(
      inventoryItemId: $inventoryItemId
      locationId: $locationId
    )
    @idempotent(
      key: $idempotencyKey
    ) {
      inventoryLevel {
        id

        item {
          id
        }

        location {
          id
        }

        quantities(
          names: ["available"]
        ) {
          name
          quantity
        }
      }

      userErrors {
        field
        message
      }
    }
  }
`,
        {
          variables: {
            inventoryItemId,
            locationId,

            /**
             * 激活后默认库存为 0。
             */

            idempotencyKey:
              operationId,
          },
        },
      );


    const json =
      await response.json();


    /**
     * GraphQL-level error
     */
    if (json.errors?.length) {
      return {
        ok: false,
        operationId,
        cellKey,
        newQuantity: 0,

        error:
          json.errors
            .map(
              (error: any) =>
                error.message,
            )
            .join("; "),
      } satisfies ActivateResult;
    }


    const payload =
      json.data
        ?.inventoryActivate;


    const userErrors =
      payload?.userErrors ?? [];


    /**
     * Shopify mutation error
     */
    if (
      userErrors.length > 0
    ) {
      return {
        ok: false,
        operationId,
        cellKey,
        newQuantity: 0,

        error:
          userErrors
            .map(
              (error: any) =>
                error.message,
            )
            .join("; "),
      } satisfies ActivateResult;
    }


    const availableQuantity =
      payload
        ?.inventoryLevel
        ?.quantities
        ?.find(
          (quantity: any) =>
            quantity.name ===
            "available",
        );


    if (!payload?.inventoryLevel?.id || typeof availableQuantity?.quantity !== "number") {
      throw new Error("Activation result could not be verified. Search again before retrying.");
    }
    return {
      ok: true,
      operationId,
      cellKey,
      newQuantity: availableQuantity.quantity,
      error: "",
    } satisfies ActivateResult;

  } catch (error) {
    return {
      ok: false,
      operationId,
      cellKey,
      newQuantity: 0,

      error:
        error instanceof Error
          ? error.message
          : "Unknown Shopify inventory activation error.",
    } satisfies ActivateResult;
  }
}


  /**
   * =========================
   * SAVE INVENTORY
   * =========================
   */
  if (intent === "save" || intent === "save_all") {
    const saveInventory = async (): Promise<SaveResult> => {
    const operationId =
      globalThis.crypto.randomUUID();

    const rawChanges = String(
      formData.get("changes") ?? "[]",
    );

    let changes: SaveChange[];

    try {
      changes = JSON.parse(rawChanges);
    } catch {
      return {
        ok: false,
        operationId,
        applied: [],
        failed: [],
        error:
          "Invalid inventory changes payload.",
      } satisfies SaveResult;
    }


    if (Array.isArray(changes) && changes.length === 0 && intent === "save_all") {
      return { ok: true, operationId, applied: [], failed: [], error: "" };
    }

    if (
      !Array.isArray(changes) ||
      changes.length === 0
    ) {
      return {
        ok: false,
        operationId,
        applied: [],
        failed: [],
        error:
          "No inventory changes were provided.",
      } satisfies SaveResult;
    }


    if (changes.length > 5000) {
      return {
        ok: false,
        operationId,
        applied: [],
        failed: [],
        error:
          "Too many inventory changes.",
      } satisfies SaveResult;
    }


    const validChanges =
      changes.filter((change) => {
        return (
          typeof change.cellKey ===
            "string" &&

          typeof change.inventoryItemId ===
            "string" &&

          typeof change.locationId ===
            "string" &&

          change.inventoryItemId.startsWith(
            "gid://shopify/InventoryItem/",
          ) &&

          change.locationId.startsWith(
            "gid://shopify/Location/",
          ) &&

          Number.isSafeInteger(
            change.fromQuantity,
          ) &&

          Number.isSafeInteger(
            change.toQuantity,
          ) &&

          change.fromQuantity !==
            change.toQuantity
        );
      });


    if (
      validChanges.length !==
      changes.length
    ) {
      return {
        ok: false,
        operationId,
        applied: [],
        failed: [],
        error:
          "Some inventory changes are invalid.",
      } satisfies SaveResult;
    }


    /**
     * Shopify 数组输入最多 250。
     */
    const batches =
      chunkArray(
        validChanges,
        250,
      );


    const applied:
      SaveAppliedChange[] = [];

    const failed:
      SaveFailedChange[] = [];


    for (
      let batchIndex = 0;
      batchIndex < batches.length;
      batchIndex++
    ) {
      const batch =
        batches[batchIndex];


      /**
       * 每批使用唯一 idempotency key。
       */
      const idempotencyKey =
        `${operationId}-${batchIndex}`;


      try {
        const response =
          await admin.graphql(
            `#graphql
              mutation SaveInventory(
                $input: InventoryAdjustQuantitiesInput!
                $idempotencyKey: String!
              ) {
                inventoryAdjustQuantities(
                  input: $input
                )
                @idempotent(
                  key: $idempotencyKey
                ) {
                  inventoryAdjustmentGroup {
                    createdAt

                    changes {
                      name
                      delta
                    }
                  }

                  userErrors {
                    field
                    message
                    code
                  }
                }
              }
            `,
            {
              variables: {
                input: {
                  reason: "correction",
                  name: "available",

                  changes: batch.map(
                    (change) => ({
                      inventoryItemId:
                        change.inventoryItemId,

                      locationId:
                        change.locationId,

                      delta:
                        change.toQuantity -
                        change.fromQuantity,

                      changeFromQuantity:
                        change.fromQuantity,
                    }),
                  ),
                },

                idempotencyKey,
              },
            },
          );


        const json =
          await response.json();


        /**
         * GraphQL-level error
         */
        if (json.errors?.length) {
          failed.push({
            cellKeys:
              batch.map(
                (change) =>
                  change.cellKey,
              ),

            message:
              json.errors
                .map(
                  (error: any) =>
                    error.message,
                )
                .join("; "),
          });

          continue;
        }


        const payload =
          json.data
            ?.inventoryAdjustQuantities;


        if (!payload || !Array.isArray(payload.userErrors)) throw new Error("Inventory write could not be verified. Re-search before retrying.");
        const userErrors =
          payload.userErrors;


        /**
         * Shopify mutation userErrors
         */
        if (
          userErrors.length > 0
        ) {
          const staleError =
            userErrors.find(
              (error: any) =>
                error.code ===
                "CHANGE_FROM_QUANTITY_STALE",
            );


          failed.push({
            cellKeys:
              batch.map(
                (change) =>
                  change.cellKey,
              ),

            message:
              staleError
                ? "Shopify inventory changed after this page was loaded. Search these SKUs again before saving."
                : userErrors
                    .map(
                      (error: any) =>
                        error.message,
                    )
                    .join("; "),

            code:
              staleError?.code ??
              userErrors[0]?.code,
          });

          continue;
        }


        if (!payload.inventoryAdjustmentGroup) throw new Error("Inventory write could not be verified. Re-search before retrying.");
        /**
         * 整批成功
         */
        for (
          const change of batch
        ) {
          applied.push({
            cellKey:
              change.cellKey,

            newQuantity:
              change.toQuantity,
          });
        }

      } catch (error) {
        failed.push({
          cellKeys:
            batch.map(
              (change) =>
                change.cellKey,
            ),

          message:
            error instanceof Error
              ? error.message
              : "Unknown Shopify inventory error.",
        });
      }
    }


    return {
      ok: failed.length === 0,
      operationId,
      applied,
      failed,
      error: "",
    } satisfies SaveResult;
    };
    const inventory = await saveInventory();
    if (intent === "save") return inventory;
    const productResult = await saveProductChanges(admin, String(formData.get("productChanges") ?? "[]"));
    return { ...inventory, ok: inventory.ok && productResult.failed.length === 0, productResult, requestKey: String(formData.get("requestKey") ?? "") } satisfies SaveResult;
  }


  /**
   * =========================
   * SEARCH SKU
   * =========================
   */
  if (intent !== "search") {
    return emptyResult;
  }


  const rawSkus = String(
    formData.get("skus") ?? "",
  );

  const skus =
    parseSkus(rawSkus);


  if (skus.length === 0) {
    return {
      ...emptyResult,

      ok: false,

      error:
        "Please enter at least one SKU.",
    };
  }


  if (skus.length > 500) {
    return {
      ...emptyResult,

      ok: false,

      searched:
        skus.length,

      error:
        "A maximum of 500 SKUs can be searched at one time.",
    };
  }


  try {
    /**
     * 每批 25 SKU。
     */
    const batches =
      chunkArray(
        skus,
        25,
      );


    const allVariants:
      any[] = [];


    for (
      const batch of batches
    ) {
      const skuQuery =
        batch
          .map(
            (sku) =>
              `sku:"${escapeSearchValue(
                sku,
              )}"`,
          )
          .join(" OR ");


      const response =
        await admin.graphql(
          `#graphql
            query SearchVariants(
              $query: String!
            ) {
              productVariants(
                first: 100
                query: $query
              ) {
                nodes {
                  id
                  sku
                  price
                  product { id }

                  inventoryItem {
                    id

                    inventoryLevels(
                      first: 250
                    ) {
                      pageInfo { hasNextPage }
                      nodes {
                        isActive

                        location {
                          id
                          name
                        }

                        quantities(
                          names: ["available"]
                        ) {
                          name
                          quantity
                        }
                      }
                    }
                  }
                }
              }
            }
          `,
          {
            variables: {
              query:
                `(${skuQuery})`,
            },
          },
        );


      const json =
        await response.json();


      if (json.errors?.length) {
        throw new Error(
          json.errors
            .map(
              (error: any) =>
                error.message,
            )
            .join("; "),
        );
      }


      const nodes =
        json.data
          ?.productVariants
          ?.nodes ?? [];


      allVariants.push(
        ...nodes,
      );
    }


    /**
     * 精确 SKU 分组。
     */
    const variantsBySku =
      new Map<
        string,
        any[]
      >();


    for (
      const variant of
        allVariants
    ) {
      if (!variant?.sku) {
        continue;
      }


      const variants =
        variantsBySku.get(
          variant.sku,
        ) ?? [];


      variants.push(
        variant,
      );


      variantsBySku.set(
        variant.sku,
        variants,
      );
    }


    const rows:
      InventoryRow[] = [];

    const notFound:
      string[] = [];

    const duplicateSkus:
      string[] = [];


    /**
     * 保持 SKU 输入顺序。
     */
    for (
      const sku of skus
    ) {
      const matches =
        variantsBySku.get(
          sku,
        ) ?? [];


      if (
        matches.length === 0
      ) {
        notFound.push(
          sku,
        );

        continue;
      }


      if (
        matches.length > 1
      ) {
        duplicateSkus.push(
          sku,
        );

        continue;
      }


      const variant =
        matches[0];


      const inventory:
        Record<
          string,
          number | null
        > = {};


      for (
        const level of
          variant
            .inventoryItem
            ?.inventoryLevels
            ?.nodes ?? []
      ) {
        const locationId =
          level.location?.id;


        if (!locationId || level.isActive === false) {
          continue;
        }


        const available =
          level.quantities
            ?.find(
              (
                quantity: any,
              ) =>
                quantity.name ===
                "available",
            );


        inventory[
          locationId
        ] =
          typeof available
            ?.quantity ===
          "number"
            ? available.quantity
            : null;
      }


      rows.push({
        variantId:
          variant.id,
        productId: variant.product.id,

        inventoryItemId:
          variant
            .inventoryItem
            .id,

        sku:
          variant.sku,

        price:
          variant.price,

        inventory,
        inventoryLevelsComplete: variant.inventoryItem?.inventoryLevels?.pageInfo?.hasNextPage === false,
      });
    }


    return {
      ok: true,
      rows,
      notFound,
      duplicateSkus,
      searched:
        skus.length,
      error: "",

      searchKey:
        `${Date.now()}-${Math.random()}`,
    } satisfies ActionResult;

  } catch (error) {
    console.error(
      error,
    );


    return {
      ...emptyResult,

      ok: false,

      searched:
        skus.length,

      error:
        error instanceof Error
          ? error.message
          : "An unknown error occurred while searching Shopify.",
    };
  }
};


export default function Index() {
  const loaderData =
    useLoaderData<typeof loader>();

  const locations =
    loaderData?.locations ?? [];

  const productMetafields =
    loaderData?.productMetafields ?? [];

  const variantMetafields =
    loaderData?.variantMetafields ?? [];

  const metafieldError =
    loaderData?.metafieldError ?? "";


  const fetcher =
    useFetcher<ActionResult>();

const saveFetcher =
  useFetcher<SaveResult>();
  const [saveJob, setSaveJob] = useState<SaveJob | null>(null);
  const savePending = useRef<string | null>(null);
  const saveJobRunning = !!saveJob && saveJob.results.length < saveJob.batches.length;
  const saveBusy = saveJobRunning || saveFetcher.state !== "idle";
  const saveSummary = useMemo((): SaveResult | undefined => {
    if (!saveJob || !saveJob.results.length) return undefined;
    const results = saveJob.results;
    return {
      ok: results.every(r => r.ok), operationId: saveJob.id,
      applied: results.flatMap(r => r.applied), failed: results.flatMap(r => r.failed),
      error: results.map(r => r.error).filter(Boolean).join("; "),
      productResult: { applied: results.flatMap(r => r.productResult?.applied ?? []), failed: results.flatMap(r => r.productResult?.failed ?? []) },
    };
  }, [saveJob]);
  useEffect(() => {
    if (!saveJob || !saveJobRunning || saveFetcher.state !== "idle") return;
    const index = saveJob.results.length;
    const key = `${saveJob.id}:${index}`;
    if (savePending.current === key) {
      const data = saveFetcher.data;
      if (data?.requestKey !== key) return;
      setSaveJob(current => current?.id === saveJob.id && current.results.length === index ? { ...current, results: [...current.results, data] } : current);
      savePending.current = null;
      return;
    }
    savePending.current = key;
    const batch = saveJob.batches[index];
    saveFetcher.submit({ intent: "save_all", requestKey: key, changes: JSON.stringify(batch.inventory), productChanges: JSON.stringify(batch.product) }, { method: "post" });
  }, [saveJob, saveJobRunning, saveFetcher]);

const activateFetcher =
  useFetcher<ActivateResult>();

  const productFieldsFetcher = useFetcher<ProductFieldsResult>();
  const referenceFetcher = useFetcher<ReferencePickerResult>();
  const [referenceTarget, setReferenceTarget] = useState<{ row: InventoryRow; rowIndex: number; column: ProductFieldColumn; searchKey: string } | null>(null);
  const [referenceSelected, setReferenceSelected] = useState<string[]>([]);
  const [referenceSearch, setReferenceSearch] = useState("");
  const [referenceQuery, setReferenceQuery] = useState("");
  const [referenceOptions, setReferenceOptions] = useState<ReferenceOption[]>([]);
  const [referenceCursor, setReferenceCursor] = useState<string | null>(null);
  const [referenceError, setReferenceError] = useState("");
  const [referenceLabels, setReferenceLabels] = useState<Record<string, string>>({});
  const referencePending = useRef<{ key: string; append: boolean } | null>(null);
  useEffect(() => {
    const data = referenceFetcher.data;
    const pending = referencePending.current;
    if (referenceFetcher.state !== "idle" || !data || !pending || data.requestKey !== pending.key) return;
    const append = pending.append;
    referencePending.current = null;
    setReferenceError(data.error);
    if (data.error) return;
    setReferenceOptions(current => [...new Map([...(append ? current : []), ...data.options].map(option => [option.id, option])).values()]);
    setReferenceCursor(data.nextCursor);
    setReferenceLabels(current => ({ ...current, ...Object.fromEntries(data.options.map(option => [option.id, option.label])) }));
  }, [referenceFetcher.state, referenceFetcher.data]);
  const [productDrafts, setProductDrafts] = useState<Record<string, ProductDraft>>({});
  const [savedProductFields, setSavedProductFields] = useState<Record<string, ProductFieldValue>>({});
  const [productEditNotice, setProductEditNotice] = useState("");
  const [excelNotice, setExcelNotice] = useState<{ message: string; error: boolean } | null>(null);
  const [excelTarget, setExcelTarget] = useState<{ column: ProductFieldColumn; start: number } | null>(null);
  const [excelText, setExcelText] = useState("");
  const [productDrag, setProductDrag] = useState<{ column: ProductFieldColumn; start: number; end: number; value: string } | null>(null);
  const bulkActivateFetcher = useFetcher<BulkActivateResult>();
  const [bulkJob, setBulkJob] = useState<BulkActivateJob | null>(null);
  const [bulkConfirm, setBulkConfirm] = useState<{ location: Location; searchKey: string; count: number } | null>(null);
  const bulkPending = useRef<{ key: string; targets: BulkActivateTarget[] } | null>(null);
  const bulkRunning = !!bulkJob && bulkJob.done < bulkJob.targets.length;
  const [columnsOpen, setColumnsOpen] = useState(false);
  const columnsSearchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!columnsOpen) return;
    columnsSearchRef.current?.focus();
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setColumnsOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [columnsOpen]);
  const [selectedProductFieldIds, setSelectedProductFieldIds] = useState<string[]>([]);
  const [columnSearch, setColumnSearch] = useState("");
  const lastFieldRequest = useRef("");
  const productColumns = useMemo(() => [
    ...STANDARD_PRODUCT_COLUMNS,
    ...productMetafields.map((field: any) => definitionToColumn(field, "PRODUCT")),
    ...variantMetafields.map((field: any) => definitionToColumn(field, "PRODUCTVARIANT")),
  ], [productMetafields, variantMetafields]);
  const selectedProductColumns = productColumns.filter((column) => selectedProductFieldIds.includes(column.id));
  const toggleProductColumn = (id: string, checked: boolean) => {
    setSelectedProductFieldIds((current) => checked
      ? current.includes(id) || current.length >= 30 ? current : [...current, id]
      : current.filter((key) => key !== id));
  };
  const columnMatches = (column: ProductFieldColumn) =>
    `${column.label} ${column.namespace ?? ""}.${column.key ?? ""} ${column.type ?? ""}`
      .toLowerCase().includes(columnSearch.trim().toLowerCase());



const [
  savedValues,
  setSavedValues,
] = useState<Record<string, number>>({});


const [
  activatingCellKey,
  setActivatingCellKey,
] = useState<string | null>(
  null,
);


  const [skuText, setSkuText] =
    useState("");


  /**
   * 用户已经修改但还没 Save 的库存。
   *
   * key:
   * Variant ID + Location ID
   *
   * value:
   * 用户输入的字符串
   */
  const [
    draftValues,
    setDraftValues,
  ] = useState<
    Record<string, string>
  >({});


  const [
    selectedLocationIds,
    setSelectedLocationIds,
  ] = useState<string[]>(
    locations.map(
      (location: Location) =>
        location.id,
    ),
  );


  const [
    dragFill,
    setDragFill,
  ] = useState<
    DragFillState | null
  >(null);





  /**
   * 保存每个库存 input 的 DOM ref。
   *
   * 用于 ↑ ↓ Enter 跳格。
   */
  const inputRefs =
    useRef<
      Map<
        string,
        HTMLInputElement
      >
    >(new Map());


  const rows =
    fetcher.data?.rows ?? [];

  const productFieldRequestKey = rows.length && selectedProductColumns.length
    ? JSON.stringify([fetcher.data?.searchKey, selectedProductColumns.map((c) => c.id)])
    : "";

  useEffect(() => {
    if (!productFieldRequestKey) {
      lastFieldRequest.current = "";
      return;
    }
    if (bulkRunning || fetcher.state !== "idle" || saveBusy || activateFetcher.state !== "idle") return;
    if (lastFieldRequest.current === productFieldRequestKey) return;
    lastFieldRequest.current = productFieldRequestKey;
    productFieldsFetcher.submit({
      intent: "load_product_fields",
      requestKey: productFieldRequestKey,
      columns: JSON.stringify(selectedProductColumns),
      productIds: JSON.stringify([...new Set(rows.map((r) => r.productId))]),
      variantIds: JSON.stringify([...new Set(rows.map((r) => r.variantId))]),
    }, { method: "post" });
  }, [productFieldRequestKey, fetcher.state, saveBusy, activateFetcher.state,
      selectedProductColumns, rows, productFieldsFetcher, bulkRunning]);

  const currentProductFields = productFieldsFetcher.data?.requestKey === productFieldRequestKey
    ? productFieldsFetcher.data : undefined;



  const notFound =
    fetcher.data?.notFound ?? [];


  const duplicateSkus =
    fetcher.data
      ?.duplicateSkus ?? [];


  const isSearching =
    fetcher.state !== "idle";
  const productBusy = bulkRunning || isSearching || saveBusy || activateFetcher.state !== "idle";
  const productChangedCount = Object.keys(productDrafts).length;
  const productInvalidCount = Object.values(productDrafts).filter(d => productValueError(d.column, d.value)).length;
  const productLimitExceeded = productChangedCount > MAX_PRODUCT_CHANGES;
  const productOwnerId = (row: InventoryRow, column: ProductFieldColumn) => column.ownerType === "PRODUCT" ? row.productId : row.variantId;
  const getProductBase = (row: InventoryRow, column: ProductFieldColumn): ProductFieldValue | undefined => {
    const key = productFieldKey(productOwnerId(row, column), column.id);
    // Preserve the snapshot associated with an unsaved change, even when the columns reload.
    if (productDrafts[key]) return productDrafts[key].base;
    if (column.id === "price") return savedProductFields[key] ?? { value: row.price, compareDigest: null };
    if (!currentProductFields || currentProductFields.error) return undefined;
    return currentProductFields.values[key] ? savedProductFields[key] ?? currentProductFields.values[key] : undefined;
  };
  const applyProductEntries = (column: ProductFieldColumn, entries: { row: InventoryRow; value: string }[]) => {
    if (productBusy || !isEditableProductColumn(column)) return false;
    const updates = new Map<string, ProductDraft>();
    for (const entry of entries) {
      const ownerId = productOwnerId(entry.row, column);
      const key = productFieldKey(ownerId, column.id);
      const base = getProductBase(entry.row, column);
      if (!base) { setProductEditNotice("Some selected fields are unavailable. Wait for data to load and try again."); return false; }
      const previous = updates.get(key);
      if (previous && previous.value !== entry.value) {
        setProductEditNotice("Paste canceled: multiple SKUs belong to the same product but contain different values. Use the same value for these rows."); return false;
      }
      updates.set(key, { ownerId, column, base, value: entry.value });
    }
    setProductEditNotice("");
    setProductDrafts(current => {
      const next = { ...current };
      for (const [key, draft] of updates) {
        const base = current[key]?.base ?? draft.base;
        if (draft.value === (base.value ?? "")) delete next[key];
        else next[key] = { ...draft, base };
      }
      return next;
    });
    return true;
  };
  const fillProductDown = (column: ProductFieldColumn, start: number, end: number, value: string) => {
    if (!value.trim() || productValueError(column, value)) return;
    const entries = rows.slice(Math.min(start,end), Math.max(start,end)+1).filter(row => !!getProductBase(row, column)).map(row => ({ row, value }));
    applyProductEntries(column, entries);
  };
  const applyExcelProduct = (text: string, column: ProductFieldColumn, start: number) => {
    if (productBusy || !isEditableProductColumn(column)) return false;
    try {
      const result = matchExcelPaste(parseProductPaste(text), rows, start, notFound.length > 0 || duplicateSkus.length > 0);
      for (const entry of result.entries) {
        const error = productValueError(column, entry.value);
        if (error) throw new Error(`${entry.row.sku}: ${error} Nothing was pasted.`);
      }
      if (result.entries.length && !applyProductEntries(column, result.entries)) { setExcelNotice(null); return false; }
      setExcelNotice({ error: false, message: `${column.label}: ${result.entries.length} row(s) matched by ${result.mode}; ${result.skipped} blank row(s) skipped. Review drafts and click Save.` });
      return true;
    } catch (error) {
      setExcelNotice({ error: true, message: error instanceof Error ? error.message : "Invalid Excel data." });
      return false;
    }
  };
  const pasteProductColumn = (event: ReactClipboardEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>, column: ProductFieldColumn, start: number, multiline: boolean) => {
    const text = event.clipboardData.getData("text/plain");
    if (!text) return;
    const excel = /<table[\s>]/i.test(event.clipboardData.getData("text/html"));
    // Keep ordinary multiline description/JSON pastes intact. Excel table data or TSV uses the grid.
    if (multiline && !excel && !text.includes("\t")) return;
    if (!excel && !/[\r\n\t]/.test(text)) return;
    event.preventDefault();
    applyExcelProduct(text, column, start);
  };
  useEffect(() => {
    if (!productDrag) return;
    const finish = () => { fillProductDown(productDrag.column, productDrag.start, productDrag.end, productDrag.value); setProductDrag(null); };
    window.addEventListener("mouseup", finish, { once: true });
    return () => window.removeEventListener("mouseup", finish);
  }, [productDrag, rows, productDrafts, currentProductFields, savedProductFields, productBusy]);
  useEffect(() => {
    const result = saveFetcher.data?.productResult;
    if (!result) return;
    setSavedProductFields(current => {
      const next = { ...current };
      for (const item of result.applied) next[item.key] = item.field;
      return next;
    });
    setProductDrafts(current => {
      const next = { ...current };
      for (const item of result.applied) delete next[item.key];
      return next;
    });
  }, [saveFetcher.data?.operationId]);
  const referenceLabel = (id: string) => referenceLabels[id] ?? currentProductFields?.referenceLabels?.[id] ?? id;
  const requestReferences = (column: ProductFieldColumn, search: string, cursor: string | null = null) => {
    const key = globalThis.crypto.randomUUID();
    referencePending.current = { key, append: !!cursor };
    setReferenceError("");
    if (!cursor) { setReferenceOptions([]); setReferenceCursor(null); setReferenceQuery(search); }
    referenceFetcher.submit({ intent: "list_reference_options", requestKey: key, column: JSON.stringify(column), search, cursor: cursor ?? "" }, { method: "post" });
  };
  const openReference = (row: InventoryRow, rowIndex: number, column: ProductFieldColumn, value: string) => {
    if (productBusy) return;
    let ids: string[];
    try { ids = referenceIds(column.type, value); } catch { setProductEditNotice("This existing reference contains unsupported IDs. It was not changed."); return; }
    setReferenceSelected(ids);
    setReferenceSearch("");
    setReferenceTarget({ row, rowIndex, column, searchKey: fetcher.data?.searchKey ?? "" });
    requestReferences(column, "");
  };
  const closeReference = () => { referencePending.current = null; setReferenceTarget(null); setReferenceError(""); };
  const applyReference = () => {
    if (!referenceTarget || productBusy || referenceTarget.searchKey !== fetcher.data?.searchKey || !referenceSelected.length) return;
    const { row, column } = referenceTarget;
    const value = column.type?.startsWith("list.") ? JSON.stringify(referenceSelected) : referenceSelected[0];
    const invalid = productValueError(column, value);
    if (invalid) { setReferenceError(invalid); return; }
    if (applyProductEntries(column, [{ row, value }])) closeReference();
  };
  const renderProductCell = (row: InventoryRow, rowIndex: number, column: ProductFieldColumn) => {
    const key = productFieldKey(productOwnerId(row, column), column.id);
    const field = getProductBase(row, column);
    const rawField = currentProductFields?.values[key];
    const value = productDrafts[key]?.value ?? field?.value ?? "";
    const changed = !!productDrafts[key];
    const error = changed ? productValueError(column, value) : "";
    const readOnly = !isEditableProductColumn(column);
    if (!field || readOnly) {
      const display = readOnly && rawField ? rawField.value ?? "—" : !currentProductFields ? "Loading…" : rawField?.value ?? "Unavailable";
      return <s-table-cell key={column.id}><div className="ei-product-readonly" title={readOnly ? "Read only — resource picker or supported editor required" : display}>{display || "—"}{readOnly ? <small>Read only</small> : null}</div></s-table-cell>;
    }
    if (isReferenceColumn(column)) {
      let ids: string[] = []; let unsupported = false;
      try { ids = referenceIds(column.type, value); } catch { unsupported = true; }
      return <s-table-cell key={column.id}>
        <div className={`inventory-cell ei-product-cell ${changed ? "is-changed" : ""} ${error ? "is-invalid" : ""}`}>
          <div className="ei-product-readonly" title={value}>{unsupported ? value : ids.length ? ids.map(referenceLabel).join(", ") : "—"}</div>
          <button type="button" className="ei-activate-all" disabled={productBusy || unsupported} onClick={() => openReference(row, rowIndex, column, value)}>{column.type?.endsWith("metaobject_reference") ? "Select entry" : "Select file"}</button>
          {ids.length && !unsupported ? <span className="fill-handle" role="button" tabIndex={productBusy ? -1 : 0} title="Double-click to fill down" aria-label={`Fill down ${column.label}`} onDoubleClick={e => { e.preventDefault(); fillProductDown(column, rowIndex, rows.length - 1, value); }} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fillProductDown(column, rowIndex, rows.length - 1, value); } }} /> : null}
        </div>
      </s-table-cell>;
    }
    const options = column.id === "status" ? ["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"] : column.type === "boolean" ? ["true", "false"] : column.type === "single_line_text_field" ? column.choices : undefined;
    const multiline = ["descriptionHtml", "seoDescription"].includes(column.id) || column.type === "multi_line_text_field" || isJsonField(column.type);
    const change = (v: string) => applyProductEntries(column, [{ row, value: v }]);
    const preview = productDrag?.column.id === column.id && rowIndex >= Math.min(productDrag.start, productDrag.end) && rowIndex <= Math.max(productDrag.start, productDrag.end);
    return <s-table-cell key={column.id}>
      <div className={`inventory-cell ei-product-cell ${changed ? "is-changed" : ""} ${error ? "is-invalid" : ""} ${preview ? "is-fill-preview" : ""}`}
        title={error || (column.ownerType === "PRODUCT" ? "Shared by all variants of this product" : column.label)}
        onMouseEnter={() => setProductDrag(current => current && current.column.id === column.id && current.end !== rowIndex ? { ...current, end: rowIndex } : current)}>
        {options ? <select className="ei-product-input" aria-label={`${row.sku} ${column.label}`} disabled={productBusy} value={value} onChange={e => change(e.currentTarget.value)} onPaste={e => pasteProductColumn(e, column, rowIndex, false)}>
          {!value || !options.includes(value) ? <option value={value}>{value || "— Select —"}</option> : null}
          {options.map(option => <option key={option} value={option}>{option}</option>)}
        </select> : multiline ? <textarea className="ei-product-input" rows={3} aria-label={`${row.sku} ${column.label}`} disabled={productBusy} value={value} placeholder={isJsonField(column.type) ? "JSON" : "—"} onChange={e => change(e.currentTarget.value)} onPaste={e => pasteProductColumn(e, column, rowIndex, true)} /> :
          <input className="ei-product-input" type="text" aria-label={`${row.sku} ${column.label}`} disabled={productBusy} value={value} placeholder="—" onChange={e => change(e.currentTarget.value)} onPaste={e => pasteProductColumn(e, column, rowIndex, false)} onFocus={e => e.currentTarget.select()} />}
        {(options || multiline || column.id === "seoTitle") && rowIndex === 0 ? <button type="button" className="ei-activate-all" disabled={productBusy}
          onClick={() => { setExcelTarget({ column, start: rowIndex }); setExcelText(""); setExcelNotice(null); }}>Paste Excel</button> : null}
        {error ? <small className="ei-product-error">{error}</small> : null}
        <span className="fill-handle" role="button" tabIndex={productBusy ? -1 : 0} title="Drag or double-click to fill down" aria-label={`Fill down ${column.label}`}
          onMouseDown={e => { if (productBusy || productValueError(column, value)) return; e.preventDefault(); e.stopPropagation(); setProductDrag({ column, start: rowIndex, end: rowIndex, value }); }}
          onDoubleClick={e => { e.preventDefault(); e.stopPropagation(); setProductDrag(null); fillProductDown(column, rowIndex, rows.length - 1, value); }}
          onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fillProductDown(column, rowIndex, rows.length - 1, value); } }} />
      </div>
    </s-table-cell>;
  };


  /**
   * 新搜索结果回来时，
   * 清除之前未保存的草稿。
   */
  useEffect(() => {
    if (!fetcher.data?.searchKey) {
      return;
    }

    setDraftValues({});
    setSavedValues({});
    setDragFill(null);
    setBulkJob(null);
    setSaveJob(null);
    savePending.current = null;
    setProductDrafts({});
    setSavedProductFields({});
    setProductEditNotice("");
    setExcelNotice(null);
    setExcelTarget(null);
    setExcelText("");
    setReferenceTarget(null);
    referencePending.current = null;
    setReferenceLabels({});
    setProductDrag(null);
    setBulkConfirm(null);
    bulkPending.current = null;

  }, [
    fetcher.data?.searchKey,
  ]);


  const selectedLocations =
    locations.filter(
      (location: Location) =>
        selectedLocationIds.includes(
          location.id,
        ),
    );


  const toggleLocation = (
    locationId: string,
    checked: boolean,
  ) => {
    setSelectedLocationIds(
      (current) => {
        if (checked) {
          return current.includes(
            locationId,
          )
            ? current
            : [
                ...current,
                locationId,
              ];
        }

        return current.filter(
          (id) =>
            id !== locationId,
        );
      },
    );
  };


  /**
   * 当前某格显示什么值。
   *
   * 如果已经被编辑，
   * 显示 draft。
   *
   * 否则显示 Shopify 原库存。
   */

const getOriginalQuantity = (
  row: InventoryRow,
  locationId: string,
) => {
  const key = createCellKey(
    row.variantId,
    locationId,
  );

  /**
   * Save 成功后的新库存
   * 优先作为当前基准值。
   */
  if (
    Object.prototype
      .hasOwnProperty.call(
        savedValues,
        key,
      )
  ) {
    return savedValues[key];
  }

  /**
   * 否则使用 Search 时
   * Shopify 返回的库存。
   */
  return row.inventory[
    locationId
  ];
};




  const canActivate = (row: InventoryRow, locationId: string) =>
    row.inventoryLevelsComplete && getOriginalQuantity(row, locationId) === undefined;

  const startBulkActivate = (location: Location) => {
    if (bulkRunning || bulkPending.current || !location.isActive ||
        fetcher.state !== "idle" || saveBusy || activateFetcher.state !== "idle") return;
    const targets = rows.filter(row => canActivate(row, location.id)).map(row => ({
      cellKey: createCellKey(row.variantId, location.id), inventoryItemId: row.inventoryItemId, sku: row.sku,
    }));
    if (!targets.length) return;
    setBulkConfirm(null);
    setBulkJob({ id: globalThis.crypto.randomUUID(), locationId: location.id, locationName: location.name,
      targets, done: 0, succeeded: 0, failed: [] });
  };

  // Run sequential small requests, preserving successes even if other SKUs fail.
  useEffect(() => {
    if (!bulkJob || !bulkRunning || bulkActivateFetcher.state !== "idle") return;
    const pending = bulkPending.current;
    if (pending) {
      const result = bulkActivateFetcher.data;
      if (result?.requestKey !== pending.key) return;
      bulkPending.current = null;
      const successes = new Set(result.applied.map(change => change.cellKey));
      const errors = result.failed.slice();
      if (result.error) {
        for (const target of pending.targets) if (!successes.has(target.cellKey) && !errors.some(e => e.sku === target.sku)) {
          errors.push({ sku: target.sku, message: result.error });
        }
      }
      // Incomplete responses are never counted as successful.
      for (const target of pending.targets) if (!successes.has(target.cellKey) && !errors.some(e => e.sku === target.sku)) {
        errors.push({ sku: target.sku, message: "Result unknown. Search again before retrying." });
      }
      setSavedValues(current => {
        const next = { ...current };
        for (const change of result.applied) next[change.cellKey] = change.newQuantity;
        return next;
      });
      setBulkJob(current => current && current.id === bulkJob.id ? {
        ...current, done: current.done + pending.targets.length,
        succeeded: current.succeeded + result.applied.length, failed: [...current.failed, ...errors],
      } : current);
      return;
    }
    const targets = bulkJob.targets.slice(bulkJob.done, bulkJob.done + ACTIVATE_BATCH_SIZE);
    const key = `${bulkJob.id}:${bulkJob.done}`;
    bulkPending.current = { key, targets };
    bulkActivateFetcher.submit({ intent: "activate_bulk", requestKey: key, locationId: bulkJob.locationId,
      targets: JSON.stringify(targets) }, { method: "post" });
  }, [bulkJob, bulkRunning, bulkActivateFetcher]);

  const getCellValue = (
    row: InventoryRow,
    locationId: string,
  ) => {
    const key = createCellKey(
      row.variantId,
      locationId,
    );

    if (
      Object.prototype
        .hasOwnProperty.call(
          draftValues,
          key,
        )
    ) {
      return draftValues[key];
    }

    const original =
      getOriginalQuantity(
        row,
        locationId,
      );

    return typeof original ===
      "number"
      ? String(original)
      : "";
  };


  /**
   * 修改单格。
   */
  const updateCellValue = (
    row: InventoryRow,
    locationId: string,
    value: string,
  ) => {
    const key = createCellKey(
      row.variantId,
      locationId,
    );

    const original =
      getOriginalQuantity(
        row,
        locationId,
      );


    /**
     * 没有 Inventory Level
     * 的 location 暂时不能修改。
     */
    if (
      typeof original !==
      "number"
    ) {
      return;
    }


    setDraftValues(
      (current) => {
        const next = {
          ...current,
        };


        /**
         * 如果用户改回原值，
         * 从 changes 里面删除。
         */
        if (
          value ===
          String(original)
        ) {
          delete next[key];
        } else {
          next[key] = value;
        }


        return next;
      },
    );

  };


  /**
   * 当前格是否被修改。
   */
  const isCellChanged = (
    row: InventoryRow,
    locationId: string,
  ) => {
    const key = createCellKey(
      row.variantId,
      locationId,
    );

    return Object.prototype
      .hasOwnProperty.call(
        draftValues,
        key,
      );
  };


  /**
   * 修改数量。
   */
  const changedCount =
    Object.keys(
      draftValues,
    ).length;


  /**
   * 检查是否存在非法库存。
   */
  const invalidCount =
    useMemo(() => {
      return Object.values(
        draftValues,
      ).filter(
        (value) =>
          !isValidInventoryValue(
            value,
          ),
      ).length;

    }, [draftValues]);


  /**
   * 上下移动 focus。
   */
  const focusInventoryCell = (
    startRow: number,
    locationId: string,
    direction: 1 | -1,
  ) => {
    let nextRow =
      startRow + direction;


    while (
      nextRow >= 0 &&
      nextRow < rows.length
    ) {
      const row = rows[nextRow];

      const quantity =
        getOriginalQuantity(
          row,
          locationId,
        );


      if (
        typeof quantity ===
        "number"
      ) {
        const key =
          createCellKey(
            row.variantId,
            locationId,
          );

        const input =
          inputRefs.current.get(
            key,
          );


        if (input) {
          input.focus();
          input.select();
        }

        return;
      }


      nextRow += direction;
    }
  };


  /**
   * Excel 键盘逻辑。
   */
  const handleCellKeyDown = (
    event:
      ReactKeyboardEvent<HTMLInputElement>,
    rowIndex: number,
    locationId: string,
  ) => {
    if (
      event.key ===
        "ArrowDown" ||
      event.key === "Enter"
    ) {
      event.preventDefault();

      focusInventoryCell(
        rowIndex,
        locationId,
        1,
      );

      return;
    }


    if (
      event.key ===
      "ArrowUp"
    ) {
      event.preventDefault();

      focusInventoryCell(
        rowIndex,
        locationId,
        -1,
      );
    }
  };


  /**
   * Excel 一整列库存粘贴。
   */
  const handleInventoryPaste = (
    event: ReactClipboardEvent<HTMLInputElement>,
    rowIndex: number,
    locationId: string,
  ) => {
    const text = event.clipboardData.getData("text/plain");
    if (!text) return;
    const excel = /<table[\s>]/i.test(event.clipboardData.getData("text/html"));
    if (!excel && !/[\r\n\t]/.test(text)) return;
    event.preventDefault();
    if (productBusy) return;
    try {
      const result = matchExcelPaste(parseProductPaste(text), rows, rowIndex, notFound.length > 0 || duplicateSkus.length > 0);
      const updates: { key: string; original: number; value: string }[] = [];
      for (const entry of result.entries) {
        const original = getOriginalQuantity(entry.row, locationId);
        if (typeof original !== "number") throw new Error(`${entry.row.sku}: Activate inventory at this location first. Nothing was pasted.`);
        if (!isValidInventoryValue(entry.value)) throw new Error(`${entry.row.sku}: Inventory must be a whole number. Nothing was pasted.`);
        updates.push({ key: createCellKey(entry.row.variantId, locationId), original, value: String(Number(entry.value)) });
      }
      setDraftValues(current => {
        const next = { ...current };
        for (const update of updates) {
          if (update.value === String(update.original)) delete next[update.key];
          else next[update.key] = update.value;
        }
        return next;
      });
      setExcelNotice({ error: false, message: `Inventory: ${result.entries.length} row(s) matched by ${result.mode}; ${result.skipped} blank row(s) skipped. Review drafts and click Save.` });
    } catch (error) {
      setExcelNotice({ error: true, message: error instanceof Error ? error.message : "Invalid Excel data." });
    }
  };

  /**
   * 开始 Excel 拖拽填充。
   */
  const fillInventoryDown = (rowIndex: number, locationId: string, value: string) => {
    if (bulkRunning || saveBusy || fetcher.state !== "idle" ||
        activateFetcher.state !== "idle" || !isValidInventoryValue(value)) return;
    const normalized = String(Number(value));
    setDragFill(null);
    setDraftValues(current => {
      const next = { ...current };
      for (let index = rowIndex; index < rows.length; index++) {
        const row = rows[index];
        const original = getOriginalQuantity(row, locationId);
        if (typeof original !== "number") continue;
        const key = createCellKey(row.variantId, locationId);
        if (normalized === String(original)) delete next[key];
        else next[key] = normalized;
      }
      return next;
    });
  };

  const startDragFill = (
    event:
      ReactMouseEvent<HTMLSpanElement>,
    rowIndex: number,
    locationId: string,
    value: string,
  ) => {
    if (
      bulkRunning || saveBusy || fetcher.state !== "idle" ||
      activateFetcher.state !== "idle" || !isValidInventoryValue(value)
    ) {
      return;
    }


    event.preventDefault();
    event.stopPropagation();


    setDragFill({
      locationId,
      startRow: rowIndex,
      endRow: rowIndex,
      value,
    });
  };


  /**
   * 鼠标经过同一个 Warehouse
   * 的其他行时更新拖拽范围。
   */
  const updateDragTarget = (
    rowIndex: number,
    locationId: string,
  ) => {
    setDragFill(
      (current) => {
        if (
          !current ||
          current.locationId !==
            locationId
        ) {
          return current;
        }


        if (
          current.endRow ===
          rowIndex
        ) {
          return current;
        }


        return {
          ...current,
          endRow: rowIndex,
        };
      },
    );
  };


  /**
   * 松开鼠标：
   * 将起始格的数值填充到整段。
   */
  useEffect(() => {
    if (!dragFill) {
      return;
    }


    const handleMouseUp =
      () => {
        const start =
          Math.min(
            dragFill.startRow,
            dragFill.endRow,
          );

        const end =
          Math.max(
            dragFill.startRow,
            dragFill.endRow,
          );


        setDraftValues(
          (current) => {
            const next = {
              ...current,
            };


            for (
              let index = start;
              index <= end;
              index++
            ) {
              const row =
                rows[index];


              if (!row) {
                continue;
              }


              const original =
                getOriginalQuantity(
                  row,
                  dragFill.locationId,
                );


              if (
                typeof original !==
                "number"
              ) {
                continue;
              }


              const key =
                createCellKey(
                  row.variantId,
                  dragFill
                    .locationId,
                );


              if (
                Number(dragFill.value) === original
              ) {
                delete next[key];
              } else {
                next[key] =
                  dragFill.value;
              }
            }


            return next;
          },
        );


        setDragFill(null);

      };


    window.addEventListener(
      "mouseup",
      handleMouseUp,
      {
        once: true,
      },
    );


    return () => {
      window.removeEventListener(
        "mouseup",
        handleMouseUp,
      );
    };

  }, [
    dragFill,
    rows,
    savedValues,
  ]);


  /**
   * 判断某格是否属于当前
   * 拖拽填充预览范围。
   */
  const isDragPreview = (
    rowIndex: number,
    locationId: string,
  ) => {
    if (
      !dragFill ||
      dragFill.locationId !==
        locationId
    ) {
      return false;
    }


    const start =
      Math.min(
        dragFill.startRow,
        dragFill.endRow,
      );

    const end =
      Math.max(
        dragFill.startRow,
        dragFill.endRow,
      );


    return (
      rowIndex >= start &&
      rowIndex <= end
    );
  };

  useEffect(() => {
  const result =
    saveFetcher.data;

  if (!result?.operationId) {
    return;
  }

  if (result.applied.length === 0) {
    return;
  }

  setSavedValues((current) => {
    const next = {
      ...current,
    };

    for (
      const change of
        result.applied
    ) {
      next[change.cellKey] =
        change.newQuantity;
    }

    return next;
  });


  setDraftValues((current) => {
    const next = {
      ...current,
    };

    for (
      const change of
        result.applied
    ) {
      delete next[
        change.cellKey
      ];
    }

    return next;
  });

}, [
  saveFetcher.data?.operationId,
]);

/**
 * Inventory Activate 成功后，
 * 当前页面直接把这个库存格变成 0。
 *
 * 不需要重新 Search。
 */
useEffect(() => {
  const result =
    activateFetcher.data;


  if (
    !result?.operationId
  ) {
    return;
  }


  /**
   * 成功
   */
  if (
    result.ok &&
    result.cellKey
  ) {
    setSavedValues(
      (current) => ({
        ...current,

        [result.cellKey]:
          result.newQuantity,
      }),
    );
  }


  /**
   * 无论成功失败，
   * 都结束当前 loading 状态。
   */
  setActivatingCellKey(
    null,
  );

}, [
  activateFetcher.data
    ?.operationId,
]);

/**
 * 激活某个 SKU 在指定 Location 的库存。
 */
const handleActivate = (
  row: InventoryRow,
  locationId: string,
) => {
  /**
   * 一次只执行一个 Activate，
   * 防止连续点击。
   */
  if (
    bulkRunning || saveBusy || fetcher.state !== "idle" ||
    activateFetcher.state !== "idle" || !canActivate(row, locationId)
  ) {
    return;
  }


  const cellKey =
    createCellKey(
      row.variantId,
      locationId,
    );


  setActivatingCellKey(
    cellKey,
  );


  activateFetcher.submit(
    {
      intent: "activate",

      cellKey,

      inventoryItemId:
        row.inventoryItemId,

      locationId,
    },
    {
      method: "post",
    },
  );
};


const handleSave = () => {
  if (
    changedCount + productChangedCount === 0 || productInvalidCount > 0 || productLimitExceeded ||
    invalidCount > 0 || bulkRunning || fetcher.state !== "idle" || activateFetcher.state !== "idle" ||
    saveBusy
  ) {
    return;
  }

  const changes: SaveChange[] = [];

  for (const row of rows) {
    for (const location of locations) {
      const key =
        createCellKey(
          row.variantId,
          location.id,
        );

      if (
        !Object.prototype
          .hasOwnProperty.call(
            draftValues,
            key,
          )
      ) {
        continue;
      }

      const original =
        getOriginalQuantity(
          row,
          location.id,
        );

      if (
        typeof original !==
        "number"
      ) {
        continue;
      }

      const newQuantity =
        Number(
          draftValues[key],
        );

      if (
        !Number.isSafeInteger(
          newQuantity,
        )
      ) {
        continue;
      }

      changes.push({
        cellKey: key,
        sku: row.sku,

        inventoryItemId:
          row.inventoryItemId,

        locationId:
          location.id,

        fromQuantity:
          original,

        toQuantity:
          newQuantity,
      });
    }
  }

  const productChanges = Object.values(productDrafts);
  if (productChanges.some(d => ["handle", "status", "price", "compareAtPrice"].includes(d.column.id)) &&
      !window.confirm("These changes may affect storefront URLs, product visibility or pricing. Save all changes?")) return;
  const batches = buildSaveBatches(changes, productChanges);
  if (!batches.length) return;
  savePending.current = null;
  setSaveJob({ id: globalThis.crypto.randomUUID(), batches, results: [] });
};



  return (
    <>
      {/*
        Excel 样式库存格。
      */}
      <style>{`
        .inventory-cell {
          position: relative;
          min-width: 110px;
          padding: 2px;
          border-radius: 4px;
        }

        .inventory-cell.is-changed {
          background: #eef4ff;
          box-shadow: inset 0 0 0 1px #458fff;
        }

        .inventory-cell.is-invalid {
          background: #fff0f0;
          box-shadow: inset 0 0 0 1px #d72c0d;
        }

        .inventory-cell.is-fill-preview {
          background: #e4efff;
          box-shadow: inset 0 0 0 2px #458fff;
        }

        .inventory-input {
          display: block;
          width: 100%;
          min-width: 90px;
          box-sizing: border-box;

          border: 1px solid transparent;
          border-radius: 4px;

          background: transparent;

          padding:
            6px
            18px
            6px
            8px;

          font: inherit;
          text-align: right;
          color: inherit;

          outline: none;
        }

        .inventory-input:hover {
          border-color: #c9cccf;
          background: rgba(
            255,
            255,
            255,
            0.7
          );
        }

        .inventory-input:focus {
          border-color: #458fff;
          box-shadow:
            0 0 0 1px #458fff;
          background: white;
        }

        .fill-handle {
          position: absolute;

          width: 8px;
          height: 8px;

          right: -2px;
          bottom: -2px;

          border: 1px solid white;
          background: #2c6ecb;

          cursor: crosshair;

          opacity: 0;

          z-index: 5;
        }

        .inventory-cell:hover
        .fill-handle,
        .inventory-cell:focus-within
        .fill-handle,
        .inventory-cell.is-changed
        .fill-handle {
          opacity: 1;
        }

        .inventory-empty {
          min-width: 110px;
          padding: 8px;
          text-align: right;
          color: #8c9196;
        }
        .ei-columns-panel {
          position: fixed; top: 54px; right: 12px; z-index: 1000;
          width: min(320px, calc(100vw - 24px));
          max-height: calc(100vh - 70px); display: flex; flex-direction: column;
          background: var(--p-color-bg-surface, #fff); color: var(--p-color-text, #303030);
          border: 1px solid #d5d5d5; border-radius: 12px;
          box-shadow: 0 6px 20px rgba(0,0,0,.16); overflow: hidden;
        }
        .ei-columns-header { flex: 0 0 auto; padding: 12px 14px; border-bottom: 1px solid #ddd; display: grid; gap: 8px; }
        .ei-columns-title { display: flex; align-items: center; justify-content: space-between; }
        .ei-columns-title button { font-size: 22px; line-height: 1; border: 0; background: transparent; cursor: pointer; color: inherit; }
        .ei-columns-header input { width: 100%; box-sizing: border-box; padding: 8px; border: 1px solid #aaa; border-radius: 6px; font: inherit; color: inherit; background: transparent; }
        .ei-columns-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; padding: 12px 14px; scrollbar-gutter: stable; }
        .ei-activate-column { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
        .ei-activate-all { font: inherit; font-size: 12px; border: 1px solid #aaa; background: #fff; color: #303030; border-radius: 5px; padding: 4px 7px; cursor: pointer; white-space: nowrap; }
        .ei-activate-all:disabled { opacity: .5; cursor: not-allowed; }
        .fill-handle:focus-visible { opacity: 1; outline: 2px solid #458fff; }
        .ei-product-cell { min-width: 150px; max-width: 320px; }
        .ei-product-input { display: block; width: 100%; min-width: 130px; box-sizing: border-box; border: 1px solid transparent; border-radius: 4px; padding: 6px 14px 6px 6px; font: inherit; color: inherit; background: transparent; }
        .ei-product-input:hover, .ei-product-input:focus { border-color: #458fff; background: #fff; outline: none; }
        textarea.ei-product-input { resize: vertical; min-height: 54px; }
        .ei-product-readonly { min-width: 150px; max-width: 260px; max-height: 110px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
        .ei-product-readonly small { display: block; color: #777; }
        .ei-product-error { display: block; color: #b42318; font-size: 11px; }
        .ei-reference-overlay { position:fixed; inset:0; z-index:1200; background:rgba(0,0,0,.35); display:flex; justify-content:center; align-items:center; padding:16px; }
        .ei-reference-dialog { width:min(580px,100%); max-height:85vh; display:flex; flex-direction:column; overflow:hidden; border-radius:12px; background:var(--p-color-bg-surface,#fff); color:var(--p-color-text,#303030); box-shadow:0 8px 30px #0003; }
        .ei-reference-heading,.ei-reference-footer { padding:14px; display:flex; justify-content:space-between; align-items:center; gap:8px; border-bottom:1px solid #ddd; }
        .ei-reference-heading button { font-size:22px; border:0; background:transparent; cursor:pointer; color:inherit; }
        .ei-reference-controls { padding:12px; display:grid; gap:8px; }
        .ei-reference-controls form { display:flex; gap:8px; }
        .ei-reference-controls form input { flex:1; min-width:0; padding:8px; font:inherit; border:1px solid #aaa; border-radius:5px; }
        .ei-reference-selected { max-height:90px; overflow:auto; overflow-wrap:anywhere; }
        .ei-reference-selected div { display:flex; justify-content:space-between; gap:8px; padding:4px; }
        .ei-reference-options { flex:1 1 auto; min-height:0; overflow-y:auto; padding:0 12px 12px; }
        .ei-reference-option { display:flex; align-items:start; gap:10px; padding:10px 4px; border-bottom:1px solid #ddd; cursor:pointer; overflow-wrap:anywhere; }
        .ei-reference-option small { display:block; color:#777; }
        .ei-reference-footer { justify-content:flex-end; border-bottom:0; border-top:1px solid #ddd; }
      `}</style>


      <s-page
        heading="Easy Inventory"
        inlineSize="base"
      >

        {/*
          Save。

          Save inventory and product changes together in batches.
        */}
<s-button
  slot="primary-action"
  variant="primary"

  disabled={
    changedCount + productChangedCount === 0 || productInvalidCount > 0 || productLimitExceeded ||
    invalidCount > 0 || bulkRunning || isSearching || activateFetcher.state !== "idle" ||
    saveBusy
  }

  loading={
    saveBusy
  }

  onClick={handleSave}
>
  {changedCount + productChangedCount > 0
    ? `Save ${changedCount + productChangedCount}`
    : "Save"}
</s-button>

        <s-button
          slot="secondary-actions"
          commandFor="sku-search-popover"
          icon="search"
        >
          Batch SKU Search
        </s-button>


        <s-button
          slot="secondary-actions"
          onClick={() => setColumnsOpen(open => !open)}
          icon="settings"
        >
          Columns
        </s-button>


        {/*
          Batch SKU Search。
        */}
        <s-popover
          id="sku-search-popover"
        >
          <s-box
            padding="base"
            inlineSize="360px"
          >
             <fetcher.Form
               method="post"
               onSubmit={(event) => {
                 if (bulkRunning || saveBusy || activateFetcher.state !== "idle" || isSearching) { event.preventDefault(); return; }
                 if ((productChangedCount || changedCount) && !window.confirm("Discard unsaved changes and search again?")) event.preventDefault();
               }}
             >
              <input
                type="hidden"
                name="intent"
                value="search"
              />


              <s-stack
                direction="block"
                gap="base"
              >
                <s-heading>
                  Exact SKU Search
                </s-heading>


                <s-paragraph>
                  Paste SKUs from
                  Excel or enter one
                  SKU per line.
                </s-paragraph>


                <s-text-area
                  name="skus"
                  label="SKUs"
                  labelAccessibilityVisibility="exclusive"
                  rows={10}
                  value={skuText}
                  placeholder={`93183G-U1
10081W-U1-XC-2
840323919548`}
                  autocomplete="off"
                  onInput={(
                    event,
                  ) => {
                    setSkuText(
                      event
                        .currentTarget
                        .value,
                    );
                  }}
                />


                <s-divider />


                <s-stack
                  direction="inline"
                  gap="small"
                >
                  <s-button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setSkuText(
                        "",
                      );
                    }}
                  >
                    Clear
                  </s-button>


                  <s-button
                    type="button"
                    variant="secondary"
                    commandFor="sku-search-popover"
                    command="--hide"
                  >
                    Close
                  </s-button>


                  <s-button
                    type="submit"
                    variant="primary"
                    loading={
                      isSearching
                    }
                    disabled={
                       !skuText.trim() || bulkRunning || isSearching || saveBusy || activateFetcher.state !== "idle"
                     }
                  >
                    Search
                  </s-button>
                </s-stack>
              </s-stack>
            </fetcher.Form>
          </s-box>
        </s-popover>


        {/*
          Columns。
        */}
        {bulkConfirm && bulkConfirm.searchKey === fetcher.data?.searchKey && !bulkRunning ? (
          <s-banner heading={`Activate ${bulkConfirm.count} SKU(s) at ${bulkConfirm.location.name}?`} tone="warning">
            <s-paragraph>Only missing inventory levels in this search will be activated. Existing active stock will not be changed.</s-paragraph>
            <s-button slot="secondary-actions" variant="secondary" onClick={() => setBulkConfirm(null)}>Cancel</s-button>
            <s-button slot="secondary-actions" variant="primary"
              disabled={isSearching || saveBusy || activateFetcher.state !== "idle"}
              onClick={() => startBulkActivate(bulkConfirm.location)}>Confirm activate</s-button>
          </s-banner>
        ) : null}
        {bulkJob ? (
          <s-banner heading={bulkRunning ? `Activating ${bulkJob.locationName}` : `Activation finished: ${bulkJob.locationName}`}
            tone={bulkJob.failed.length ? "warning" : bulkRunning ? "info" : "success"}>
            <div aria-live="polite">{bulkJob.done}/{bulkJob.targets.length} processed · {bulkJob.succeeded} active · {bulkJob.failed.length} failed</div>
            {bulkRunning ? <progress value={bulkJob.done} max={bulkJob.targets.length} style={{ width: "100%" }} /> : null}
            {bulkJob.failed.length ? <div style={{ maxHeight: "130px", overflowY: "auto" }}>{bulkJob.failed.map((failure, index) => <div key={index}>{failure.sku}: {failure.message}</div>)}</div> : null}
          </s-banner>
        ) : null}
        {saveJobRunning && saveJob ? <s-banner heading="Saving changes" tone="info"><div aria-live="polite">{saveJob.results.length}/{saveJob.batches.length} batches completed</div><progress value={saveJob.results.length} max={saveJob.batches.length} style={{width:"100%"}} /></s-banner> : null}
        {excelNotice ? <s-banner heading={excelNotice.error ? "Excel paste canceled" : "Excel paste preview"} tone={excelNotice.error ? "warning" : "info"}>{excelNotice.message}<s-button slot="secondary-actions" variant="secondary" onClick={() => setExcelNotice(null)}>Dismiss</s-button></s-banner> : null}
        {excelTarget ? <s-section heading={`Paste Excel — ${excelTarget.column.label}`}>
          <s-paragraph>Paste one value column (from the first row), or two columns (SKU and value). Empty cells are skipped. This only prepares changes.</s-paragraph>
          <textarea rows={6} aria-label="Excel clipboard data" style={{width:"100%",boxSizing:"border-box"}} value={excelText} disabled={productBusy} onChange={event => setExcelText(event.currentTarget.value)} placeholder="Paste Excel data here" />
          <s-stack direction="inline" gap="small"><s-button variant="primary" disabled={productBusy || !excelText.trim()} onClick={() => { if (applyExcelProduct(excelText, excelTarget.column, excelTarget.start)) { setExcelTarget(null); setExcelText(""); } }}>Apply to table</s-button><s-button variant="secondary" onClick={() => {setExcelTarget(null);setExcelText("");}}>Cancel</s-button></s-stack>
        </s-section> : null}
        {referenceTarget ? <div className="ei-reference-overlay" onKeyDown={event => { if (event.key === "Escape") closeReference(); }}>
          <section className="ei-reference-dialog" role="dialog" aria-modal="true" aria-label={`Select ${referenceTarget.column.label}`}>
            <div className="ei-reference-heading"><strong>{referenceTarget.column.label} — SKU {referenceTarget.row.sku}</strong><button type="button" onClick={closeReference} aria-label="Close reference picker">×</button></div>
            <div className="ei-reference-controls">
              <form onSubmit={event => { event.preventDefault(); requestReferences(referenceTarget.column, referenceSearch.trim()); }}>
                <input autoFocus type="search" aria-label="Search existing references" placeholder={referenceTarget.column.type?.endsWith("metaobject_reference") ? "Search entry name" : "Search filename"} value={referenceSearch} onChange={event => setReferenceSearch(event.currentTarget.value)} />
                <button type="submit" className="ei-activate-all" disabled={referenceFetcher.state !== "idle"}>Search</button>
              </form>
              <small>Selected: {referenceSelected.length} · Changes are drafts until Save.</small>
              {referenceSelected.length > 0 ? <div className="ei-reference-selected">{referenceSelected.map(id => <div key={id}>{referenceLabel(id)}{referenceTarget.column.type?.startsWith("list.") ? <button type="button" className="ei-activate-all" onClick={() => setReferenceSelected(current => current.filter(v => v !== id))}>Remove</button> : null}</div>)}</div> : null}
            </div>
            <div className="ei-reference-options">
              {referenceError ? <s-banner tone="critical">{referenceError}</s-banner> : null}
              {referenceFetcher.state !== "idle" ? <p aria-live="polite">Loading references…</p> : null}
              {referenceOptions.map(option => <label key={option.id} className="ei-reference-option">
                <input type={referenceTarget.column.type?.startsWith("list.") ? "checkbox" : "radio"} name="ei-reference-choice" checked={referenceSelected.includes(option.id)} onChange={event => { const checked = event.currentTarget.checked; setReferenceSelected(current => referenceTarget.column.type?.startsWith("list.") ? checked ? current.includes(option.id) ? current : [...current, option.id] : current.filter(id => id !== option.id) : [option.id]); }} />
                <span>{option.label}<small>{option.detail} · {option.id.split("/").pop()}</small></span>
              </label>)}
              {!referenceOptions.length && referenceFetcher.state === "idle" && !referenceError ? <p>No matching supported references on this page.</p> : null}
              {referenceCursor ? <button type="button" className="ei-activate-all" disabled={referenceFetcher.state !== "idle"} onClick={() => requestReferences(referenceTarget.column, referenceQuery, referenceCursor)}>Load more</button> : null}
            </div>
            <div className="ei-reference-footer"><s-button variant="secondary" onClick={closeReference}>Cancel</s-button><s-button variant="primary" disabled={productBusy || referenceFetcher.state !== "idle" || !!referenceError || !referenceSelected.length || referenceSelected.length > 128} onClick={applyReference}>Apply to table</s-button></div>
          </section>
        </div> : null}
        {productEditNotice ? <s-banner heading="Product edit not applied" tone="warning">{productEditNotice}</s-banner> : null}
        {productInvalidCount || productLimitExceeded ? <s-banner heading="Check product changes" tone="critical">{productInvalidCount ? `${productInvalidCount} invalid product field(s). ` : ""}{productLimitExceeded ? `Maximum ${MAX_PRODUCT_CHANGES} product changes per save. Discard or reduce this batch.` : ""}</s-banner> : null}
        {saveSummary?.productResult?.applied.length ? <s-banner heading="Product fields saved" tone="success">{saveSummary.productResult.applied.length} product field change(s) saved.</s-banner> : null}
        {saveSummary?.productResult?.failed.length ? <s-banner heading="Some product changes could not be saved" tone="critical"><div style={{maxHeight:"180px",overflowY:"auto"}}>{saveSummary.productResult.failed.map((failure,i) => <div key={i}>{failure.keys.length ? `${failure.keys.length} field(s) [${failure.keys.slice(0, 2).map(key => key.split("::").pop()).join(", ")}${failure.keys.length > 2 ? ", …" : ""}]: ` : ""}{failure.message}</div>)}</div><div>Failed changes remain in the editor. If a field has changed in Shopify, discard drafts and search again.</div></s-banner> : null}
        {productChangedCount ? <s-banner heading={`${productChangedCount} unsaved product field change(s)`} tone="info"><s-paragraph>Product fields shared by multiple SKUs are saved once. Hidden column drafts are also included.</s-paragraph><s-button variant="secondary" disabled={productBusy} onClick={() => { if (window.confirm("Discard all unsaved product changes?")) { setProductDrafts({}); setProductEditNotice(""); } }}>Discard product changes</s-button></s-banner> : null}
        {currentProductFields?.error ? (
          <s-banner heading="Product fields could not be loaded" tone="critical">
            {currentProductFields.error}
          </s-banner>
        ) : null}
        {rows.length > 0 && selectedProductColumns.length > 0 && !currentProductFields ? (
          <s-paragraph>Loading selected product fields…</s-paragraph>
        ) : null}

        {/*
          Search error。
        */}
        {fetcher.data?.error ? (
          <s-banner
            heading="Search failed"
            tone="critical"
          >
            {
              fetcher.data
                .error
            }
          </s-banner>
        ) : null}


        {/*
          找不到 SKU。
        */}
        {notFound.length >
        0 ? (
          <s-banner
            heading={`${notFound.length} SKU${
              notFound.length ===
              1
                ? ""
                : "s"
            } not found`}
            tone="warning"
          >
            {notFound.join(
              ", ",
            )}
          </s-banner>
        ) : null}


        {/*
          Duplicate SKU。
        */}
        {duplicateSkus.length >
        0 ? (
          <s-banner
            heading={`${duplicateSkus.length} duplicate SKU${
              duplicateSkus
                .length === 1
                ? ""
                : "s"
            } detected`}
            tone="warning"
          >
            These SKUs match
            more than one
            Shopify variant
            and were not
            loaded:{" "}
            {duplicateSkus.join(
              ", ",
            )}
          </s-banner>
        ) : null}


        {/*
          用户输入非法库存。
        */}
        {invalidCount > 0 ? (
          <s-banner
            heading="Invalid inventory value"
            tone="critical"
          >
            {invalidCount} edited
            cell
            {invalidCount === 1
              ? ""
              : "s"}{" "}
            contain an invalid
            quantity. Inventory
            must be a whole
            number.
          </s-banner>
        ) : null}


{saveSummary?.applied.length ? (
  <s-banner
    heading="Inventory saved"
    tone="success"
  >
    {
      saveSummary
        .applied.length
    } inventory change
    {
      saveSummary
        .applied.length === 1
        ? ""
        : "s"
    } saved successfully.
  </s-banner>
) : null}


{saveSummary?.failed.length ? (
  <s-banner
    heading="Some inventory changes could not be saved"
    tone="critical"
  >
    {saveSummary.failed
      .map(
        (failure) =>
          failure.message,
      )
      .join(" ")}
  </s-banner>
) : null}


{saveSummary?.error ? (
  <s-banner
    heading="Inventory save failed"
    tone="critical"
  >
    {saveSummary.error}
  </s-banner>
) : null}

{activateFetcher.data?.error ? (
  <s-banner
    heading="Inventory activation failed"
    tone="critical"
  >
    {
      activateFetcher.data
        .error
    }
  </s-banner>
) : null}


        {/*
          Inventory Table。
        */}
        <s-section
          padding="none"
        >
          <s-table
            loading={
              isSearching
            }
          >
            <s-table-header-row>
              <s-table-header
                listSlot="primary"
              >
                SKU
              </s-table-header>


              <s-table-header
                format="currency"
              >
                Price
              </s-table-header>


              {selectedProductColumns.map((column) => (
                <s-table-header key={column.id}>
                  {column.label}{column.kind === "metafield" ? (column.ownerType === "PRODUCT" ? " (Product)" : " (Variant)") : ""}
                </s-table-header>
              ))}
               {selectedLocations.map((location: Location) => {
                 const count = rows.filter(row => canActivate(row, location.id)).length;
                 const runningHere = bulkRunning && bulkJob?.locationId === location.id;
                 return (
                   <s-table-header key={location.id} format="numeric">
                     <div className="ei-activate-column">
                       <span>{location.name} – Available</span>
                       {count > 0 || runningHere ? (
                         <button type="button" className="ei-activate-all"
                           disabled={!location.isActive || bulkRunning || isSearching || saveBusy || activateFetcher.state !== "idle"}
                           onClick={() => setBulkConfirm({ location, searchKey: fetcher.data?.searchKey ?? "", count })}>
                           {runningHere ? `Activating ${bulkJob?.done}/${bulkJob?.targets.length}` : `Activate all (${count})`}
                         </button>
                       ) : null}
                     </div>
                   </s-table-header>
                 );
               })}
            </s-table-header-row>


            <s-table-body>
              {rows.map(
                (
                  row,
                  rowIndex,
                ) => (
                  <s-table-row
                    key={
                      row.variantId
                    }
                  >
                    <s-table-cell>
                      {row.sku}
                    </s-table-cell>


                    {renderProductCell(row, rowIndex, PRICE_COLUMN)}
                    {selectedProductColumns.map(column => renderProductCell(row, rowIndex, column))}
                    {selectedLocations.map(
                      (
                        location:
                          Location,
                      ) => {
                        const original =
                          getOriginalQuantity(
                            row,
                            location.id,
                          );

/**
 * 当前 SKU 在这个 Location
 * 尚未开启库存。
 */
if (
  typeof original !==
  "number"
) {
  if (!canActivate(row, location.id) || !location.isActive) {
    return <s-table-cell key={location.id}><div className="inventory-empty" title="Inventory state unavailable or location inactive">—</div></s-table-cell>;
  }
  const cellKey =
    createCellKey(
      row.variantId,
      location.id,
    );

  const isActivating =
    activatingCellKey ===
      cellKey &&
    activateFetcher.state !==
      "idle";

  return (
    <s-table-cell
      key={location.id}
    >
      <div
        className="inventory-empty"
        title="Inventory is not active at this location."
      >
        <s-button
          type="button"
          variant="secondary"
          loading={
            isActivating
          }
          disabled={bulkRunning || isSearching || saveBusy || activateFetcher.state !== "idle"}
          onClick={() => {
            handleActivate(
              row,
              location.id,
            );
          }}
        >
          Activate
        </s-button>
      </div>
    </s-table-cell>
  );
}


                        const key =
                          createCellKey(
                            row.variantId,
                            location.id,
                          );


                        const value =
                          getCellValue(
                            row,
                            location.id,
                          );


                        const changed =
                          isCellChanged(
                            row,
                            location.id,
                          );


                        const invalid =
                          changed &&
                          !isValidInventoryValue(
                            value,
                          );


                        const preview =
                          isDragPreview(
                            rowIndex,
                            location.id,
                          );


                        const classes = [
                          "inventory-cell",

                          changed
                            ? "is-changed"
                            : "",

                          invalid
                            ? "is-invalid"
                            : "",

                          preview
                            ? "is-fill-preview"
                            : "",
                        ]
                          .filter(
                            Boolean,
                          )
                          .join(" ");


                        return (
                          <s-table-cell
                            key={
                              location.id
                            }
                          >
                            <div
                              className={
                                classes
                              }
                              onMouseEnter={() => {
                                updateDragTarget(
                                  rowIndex,
                                  location.id,
                                );
                              }}
                            >
                              <input
                                ref={(
                                  element,
                                ) => {
                                  if (
                                    element
                                  ) {
                                    inputRefs
                                      .current
                                      .set(
                                        key,
                                        element,
                                      );
                                  } else {
                                    inputRefs
                                      .current
                                      .delete(
                                        key,
                                      );
                                  }
                                }}
                                className="inventory-input"
                                disabled={bulkRunning || isSearching || saveBusy || activateFetcher.state !== "idle"}
                                type="text"
                                inputMode="numeric"
                                autoComplete="off"
                                aria-label={`${row.sku} ${location.name} available inventory`}
                                value={
                                  value
                                }
                                onFocus={(
                                  event,
                                ) => {
                                  event
                                    .currentTarget
                                    .select();
                                }}
                                onChange={(
                                  event,
                                ) => {
                                  const nextValue =
                                    event
                                      .currentTarget
                                      .value;


                                  /**
                                   * 允许：
                                   * ""
                                   * "-"
                                   * "-10"
                                   * "0"
                                   * "100"
                                   *
                                   * 非数字字符不允许进入。
                                   */
                                  if (
                                    nextValue ===
                                      "" ||
                                    nextValue ===
                                      "-" ||
                                    /^-?\d+$/.test(
                                      nextValue,
                                    )
                                  ) {
                                    updateCellValue(
                                      row,
                                      location.id,
                                      nextValue,
                                    );
                                  }
                                }}
                                onPaste={(
                                  event,
                                ) => {
                                  handleInventoryPaste(
                                    event,
                                    rowIndex,
                                    location.id,
                                  );
                                }}
                                onKeyDown={(
                                  event,
                                ) => {
                                  handleCellKeyDown(
                                    event,
                                    rowIndex,
                                    location.id,
                                  );
                                }}
                              />


                              <span
                                className="fill-handle"
                                title="Drag to fill, or double-click to fill all rows below"
                                role="button"
                                tabIndex={0}
                                aria-label="Fill inventory down"
                                onDoubleClick={(event) => { event.preventDefault(); event.stopPropagation(); fillInventoryDown(rowIndex, location.id, value); }}
                                onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); fillInventoryDown(rowIndex, location.id, value); } }}
                                onMouseDown={(
                                  event,
                                ) => {
                                  startDragFill(
                                    event,
                                    rowIndex,
                                    location.id,
                                    value,
                                  );
                                }}
                              />
                            </div>
                          </s-table-cell>
                        );
                      },
                    )}
                  </s-table-row>
                ),
              )}
            </s-table-body>
          </s-table>
        </s-section>


        {/*
          Empty State。
        */}
        {rows.length === 0 &&
        !isSearching ? (
          <s-section>
            <s-paragraph>
              No SKUs loaded.
              Use Batch SKU
              Search to load
              inventory.
            </s-paragraph>
          </s-section>
        ) : null}


        {/*
          状态栏。
        */}
        {rows.length > 0 ? (
          <s-section>
            <s-stack
              direction="inline"
              gap="base"
            >
              <s-paragraph>
                {
                  rows.length
                }{" "}
                SKU(s) loaded
              </s-paragraph>


              <s-paragraph>
                {
                  changedCount
                }{" "}
                inventory change
                {changedCount ===
                1
                  ? ""
                  : "s"}
              </s-paragraph>
              <s-paragraph>{productChangedCount} product field change(s)</s-paragraph>
            </s-stack>
          </s-section>
        ) : null}
      </s-page>
        {columnsOpen ? (
          <aside className="ei-columns-panel" aria-label="Columns">
            <div className="ei-columns-header">
              <div className="ei-columns-title"><strong>Columns</strong><button type="button" onClick={() => setColumnsOpen(false)} aria-label="Close columns">×</button></div>
              <input ref={columnsSearchRef} type="search" aria-label="Search columns" placeholder="Search columns"
                value={columnSearch} onChange={event => setColumnSearch(event.currentTarget.value)} />
              <small>{selectedProductFieldIds.length}/30 optional product columns</small>
            </div>
            <div className="ei-columns-scroll" tabIndex={0} aria-label="Available columns">
            <s-stack
              direction="block"
              gap="base"
            >
              <s-divider />


              <s-stack
                direction="block"
                gap="small"
              >
                <s-heading>
                  Product
                </s-heading>


                <s-checkbox
                  label="SKU"
                  checked
                  disabled
                />


                <s-checkbox
                  label="Price (shop currency)"
                  checked
                  disabled
                />
                {STANDARD_PRODUCT_COLUMNS.filter((c) => !["seoTitle", "seoDescription", "handle"].includes(c.id) && columnMatches(c)).map((column) => (
                  <s-checkbox key={column.id} label={column.label}
                    checked={selectedProductFieldIds.includes(column.id)}
                    disabled={!selectedProductFieldIds.includes(column.id) && selectedProductFieldIds.length >= 30}
                    onChange={(event) => toggleProductColumn(column.id, event.currentTarget.checked)} />
                ))}
              </s-stack>
              <s-divider />
              <s-stack direction="block" gap="small">
                <s-heading>Search engine listing</s-heading>
                {STANDARD_PRODUCT_COLUMNS.filter((c) => ["seoTitle", "seoDescription", "handle"].includes(c.id) && columnMatches(c)).map((column) => (
                  <s-checkbox key={column.id} label={column.label}
                    checked={selectedProductFieldIds.includes(column.id)}
                    disabled={!selectedProductFieldIds.includes(column.id) && selectedProductFieldIds.length >= 30}
                    onChange={(event) => toggleProductColumn(column.id, event.currentTarget.checked)} />
                ))}
              </s-stack>


              <s-divider />


              <s-stack
                direction="block"
                gap="small"
              >
                <s-heading>
                  Product metafields
                  ({productMetafields.length})
                </s-heading>

                {productMetafields.map((field: any) => definitionToColumn(field, "PRODUCT")).filter(columnMatches).map((column) => (
                  <s-box key={column.id}>
                    <s-checkbox label={column.label}
                      checked={selectedProductFieldIds.includes(column.id)}
                      disabled={!selectedProductFieldIds.includes(column.id) && selectedProductFieldIds.length >= 30}
                      onChange={(event) => toggleProductColumn(column.id, event.currentTarget.checked)} />
                    <div style={{ fontSize: "11px", color: "#777", marginLeft: "24px" }}>
                      {column.namespace}.{column.key}{" · "}{column.type}
                    </div>
                  </s-box>
                ))}
              </s-stack>

              <s-divider />

              <s-stack
                direction="block"
                gap="small"
              >
                <s-heading>
                  Variant metafields
                  ({variantMetafields.length})
                </s-heading>

                {variantMetafields.map((field: any) => definitionToColumn(field, "PRODUCTVARIANT")).filter(columnMatches).map((column) => (
                  <s-box key={column.id}>
                    <s-checkbox label={column.label}
                      checked={selectedProductFieldIds.includes(column.id)}
                      disabled={!selectedProductFieldIds.includes(column.id) && selectedProductFieldIds.length >= 30}
                      onChange={(event) => toggleProductColumn(column.id, event.currentTarget.checked)} />
                    <div style={{ fontSize: "11px", color: "#777", marginLeft: "24px" }}>
                      {column.namespace}.{column.key}{" · "}{column.type}
                    </div>
                  </s-box>
                ))}
              </s-stack>

              {metafieldError ? (
                <s-banner tone="critical">
                  {metafieldError}
                </s-banner>
              ) : null}

              <s-divider />

              <s-stack
                direction="block"
                gap="small"
              >
                <s-heading>
                  Quantities by
                  location
                </s-heading>


                {locations.map(
                  (
                    location:
                      Location,
                  ) => (
                    <s-checkbox
                      key={
                        location.id
                      }
                      label={
                        location.name
                      }
                      checked={
                        selectedLocationIds
                          .includes(
                            location.id,
                          )
                      }
                      onChange={(
                        event,
                      ) => {
                        toggleLocation(
                          location.id,
                          event
                            .currentTarget
                            .checked,
                        );
                      }}
                    />
                  ),
                )}
              </s-stack>
            </s-stack>
            </div>
          </aside>
        ) : null}

    </>
  );
}


export const headers:
  HeadersFunction = (
    headersArgs,
  ) => {
    return boundary.headers(
      headersArgs,
    );
  };