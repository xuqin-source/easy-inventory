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
  inventoryItemId: string;
  sku: string;
  price: string;

  inventory: Record<string, number | null>;
};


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
};

type ActivateResult = {
  ok: boolean;
  operationId: string;
  cellKey: string;
  newQuantity: number;
  error: string;
};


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


function formatPrice(price: string) {
  const value = Number(price);

  if (!Number.isFinite(value)) {
    return price;
  }

  return `$${value.toFixed(2)}`;
}

/**
 * 页面打开时读取店铺所有 Active Locations。
 */
export const loader = async ({
  request,
}: LoaderFunctionArgs) => {
  const { admin } =
    await authenticate.admin(request);

  const response =
    await admin.graphql(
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

  const responseJson =
    await response.json();

  const locations =
    responseJson.data
      ?.locations
      ?.nodes ?? [];

  return {
    locations,
  };
};


/**
 * 批量 SKU Search + Inventory Save
 */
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


    return {
      ok: true,
      operationId,
      cellKey,

      newQuantity:
        typeof availableQuantity
          ?.quantity ===
        "number"
          ? availableQuantity.quantity
          : 0,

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
  if (intent === "save") {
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


        const userErrors =
          payload?.userErrors ?? [];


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

                  inventoryItem {
                    id

                    inventoryLevels(
                      first: 250
                    ) {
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


        if (!locationId) {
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

        inventoryItemId:
          variant
            .inventoryItem
            .id,

        sku:
          variant.sku,

        price:
          variant.price,

        inventory,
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


  const fetcher =
    useFetcher<ActionResult>();

const saveFetcher =
  useFetcher<SaveResult>();

const activateFetcher =
  useFetcher<ActivateResult>();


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


  const notFound =
    fetcher.data?.notFound ?? [];


  const duplicateSkus =
    fetcher.data
      ?.duplicateSkus ?? [];


  const isSearching =
    fetcher.state !== "idle";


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
    event:
      ReactClipboardEvent<HTMLInputElement>,
    rowIndex: number,
    locationId: string,
  ) => {
    const clipboard =
      event.clipboardData
        .getData("text");


    if (!clipboard) {
      return;
    }


    /**
     * 支持：
     *
     * 1
     * 2
     * 3
     *
     * 以及 Excel tab 数据。
     *
     * 当前只取第一列。
     */
    const values = clipboard
      .split(/\r?\n/)
      .map(
        (line) =>
          line
            .split("\t")[0]
            ?.trim() ?? "",
      )
      .filter(
        (value) =>
          value !== "",
      );


    /**
     * 只有一个值时，
     * 继续使用普通输入行为。
     */
    if (
      values.length <= 1
    ) {
      return;
    }


    event.preventDefault();


    setDraftValues(
      (current) => {
        const next = {
          ...current,
        };


        values.forEach(
          (
            value,
            offset,
          ) => {
            const targetIndex =
              rowIndex + offset;


            if (
              targetIndex >=
              rows.length
            ) {
              return;
            }


            const targetRow =
              rows[
                targetIndex
              ];


            const original =
              getOriginalQuantity(
                targetRow,
                locationId,
              );


            /**
             * 没有 Inventory Level
             * 的格子跳过。
             */
            if (
              typeof original !==
              "number"
            ) {
              return;
            }


            /**
             * 只接受整数。
             */
            if (
              !isValidInventoryValue(
                value,
              )
            ) {
              return;
            }


            const key =
              createCellKey(
                targetRow.variantId,
                locationId,
              );


            if (
              value ===
              String(original)
            ) {
              delete next[key];
            } else {
              next[key] =
                String(
                  Number(value),
                );
            }
          },
        );


        return next;
      },
    );


  };


  /**
   * 开始 Excel 拖拽填充。
   */
  const startDragFill = (
    event:
      ReactMouseEvent<HTMLSpanElement>,
    rowIndex: number,
    locationId: string,
    value: string,
  ) => {
    if (
      !isValidInventoryValue(
        value,
      )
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
                dragFill.value ===
                String(original)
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
    activateFetcher.state !==
    "idle"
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
    changedCount === 0 ||
    invalidCount > 0 ||
    saveFetcher.state !== "idle"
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

  saveFetcher.submit(
    {
      intent: "save",
      changes:
        JSON.stringify(
          changes,
        ),
    },
    {
      method: "post",
    },
  );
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
      `}</style>


      <s-page
        heading="Easy Inventory"
        inlineSize="base"
      >

        {/*
          Save。

          这一版先只激活，
          下一步再连接 Shopify。
        */}
<s-button
  slot="primary-action"
  variant="primary"

  disabled={
    changedCount === 0 ||
    invalidCount > 0 ||
    saveFetcher.state !== "idle"
  }

  loading={
    saveFetcher.state !== "idle"
  }

  onClick={handleSave}
>
  {changedCount > 0
    ? `Save ${changedCount}`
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
          commandFor="columns-popover"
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
                      !skuText.trim()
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
        <s-popover
          id="columns-popover"
        >
          <s-box
            padding="base"
            inlineSize="280px"
          >
            <s-stack
              direction="block"
              gap="base"
            >
              <s-heading>
                Columns
              </s-heading>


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
                  label="Price"
                  checked
                  disabled
                />
              </s-stack>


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
          </s-box>
        </s-popover>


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


{saveFetcher.data?.applied.length ? (
  <s-banner
    heading="Inventory saved"
    tone="success"
  >
    {
      saveFetcher.data
        .applied.length
    } inventory change
    {
      saveFetcher.data
        .applied.length === 1
        ? ""
        : "s"
    } saved successfully.
  </s-banner>
) : null}


{saveFetcher.data?.failed.length ? (
  <s-banner
    heading="Some inventory changes could not be saved"
    tone="critical"
  >
    {saveFetcher.data.failed
      .map(
        (failure) =>
          failure.message,
      )
      .join(" ")}
  </s-banner>
) : null}


{saveFetcher.data?.error ? (
  <s-banner
    heading="Inventory save failed"
    tone="critical"
  >
    {saveFetcher.data.error}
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


              {selectedLocations.map(
                (
                  location:
                    Location,
                ) => (
                  <s-table-header
                    key={
                      location.id
                    }
                    format="numeric"
                  >
                    {
                      location.name
                    }{" "}
                    – Available
                  </s-table-header>
                ),
              )}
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


                    <s-table-cell>
                      {formatPrice(
                        row.price,
                      )}
                    </s-table-cell>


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
          disabled={
            activateFetcher.state !==
              "idle" &&
            !isActivating
          }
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
                                title="Drag to fill"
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
            </s-stack>
          </s-section>
        ) : null}
      </s-page>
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