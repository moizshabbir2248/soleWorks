const express = require("express");
const multer = require("multer");
const path = require("path");
const db = require("../db");
const authenticate = require("../middleware/auth");
const { inspectUploadedImage, fileToDataUrl, INVALID_IMAGE_MESSAGE } = require("../middleware/upload");

const router = express.Router();
const MAX_IMAGES = 5;
const MAX_FILE_SIZE = 2 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png"]);
const ALLOWED_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png"]);

const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    if (!file || !ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      return cb(new Error(INVALID_IMAGE_MESSAGE), false);
    }
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      return cb(new Error(INVALID_IMAGE_MESSAGE), false);
    }
    cb(null, true);
  },
  limits: {
    files: MAX_IMAGES,
    fileSize: MAX_FILE_SIZE,
    fields: 30,
  },
});

function uploadProductImages(req, res, next) {
  upload.array("images", MAX_IMAGES)(req, res, (err) => {
    if (!err) return next();
    console.error("Error uploading product images:", err);
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ message: "Image is too large. Maximum size is 2MB." });
      }
      if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
        return res.status(400).json({ message: "You can upload a maximum of 5 images." });
      }
      return res.status(400).json({ message: err.message || "Image upload failed." });
    }
    return res.status(400).json({ message: err.message || "Image upload failed." });
  });
}

function inspectProductImages(req, res, next) {
  inspectUploadedImage(req, res, (err) => {
    if (!err) return next();
    console.error("Error validating product images:", err);
    return res.status(400).json({ message: err.message || "Uploaded file is not a valid image." });
  });
}

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function isTransientDbError(err) {
  if (!err) return false;
  const code = String(err.code || "");
  return (
    code === "DB_CONFIG" ||
    code === "57014" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    /timeout|timed out|terminating connection|connection terminated/i.test(
      String(err.message || "")
    )
  );
}

function parseSizes(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
}

let ensureProductColumnsPromise = null;

function ensureProductColumns() {
  if (!ensureProductColumnsPromise) {
    ensureProductColumnsPromise = (async () => {
      await db.query(
        `ALTER TABLE products
           ADD COLUMN IF NOT EXISTS size_eu TEXT,
           ADD COLUMN IF NOT EXISTS size_us_uk TEXT,
           ADD COLUMN IF NOT EXISTS insole_cm TEXT,
           ADD COLUMN IF NOT EXISTS old_price NUMERIC(10,2)`
      );
      try {
        await db.query("ALTER TABLE products ALTER COLUMN size DROP NOT NULL");
      } catch (err) {
        console.error("Could not relax legacy products.size constraint:", err && err.message ? err.message : err);
      }
    })().catch((err) => {
      ensureProductColumnsPromise = null;
      console.error("Error ensuring product columns:", err);
      throw err;
    });
  }
  return ensureProductColumnsPromise;
}

const PRODUCTS_CACHE_TTL_MS = 30 * 1000;
const IMAGE_CACHE_TTL_MS = 10 * 60 * 1000;
const IMAGE_CACHE_MAX_ENTRIES = 120;
let productsCache = null;
let productsCacheExpiresAt = 0;
let productsCachePromise = null;
let productsCacheVersion = 0;
const imageCache = new Map();
const imageCachePromises = new Map();

function clearImageCache() {
  imageCache.clear();
  imageCachePromises.clear();
}

function clearProductsCache() {
  productsCacheVersion++;
  productsCache = null;
  productsCacheExpiresAt = 0;
  productsCachePromise = null;
  clearImageCache();
}

function buildProductImageUrls(id, count) {
  const urls = [];
  const safeId = encodeURIComponent(String(id));
  for (let i = 0; i < count; i++) {
    urls.push(i === 0 ? `/api/products/${safeId}/image` : `/api/products/${safeId}/image/${i}`);
  }
  return urls;
}

function withProductImageMetadata(product) {
  const imageCount = Math.max(0, Number(product.image_count) || 0);
  const images = buildProductImageUrls(product.id, imageCount);
  return {
    ...product,
    images,
    image_url: images[0] || null,
    has_image: imageCount > 0,
    image_count: imageCount,
  };
}

function parseStoredImage(value) {
  let raw = value;
  if (raw && typeof raw === "object" && !Buffer.isBuffer(raw)) {
    raw = raw.url || raw.src || raw.path || "";
  }
  if (typeof raw !== "string") return null;

  const text = raw.trim();
  if (!text) return null;

  const dataUrl = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(text);
  if (dataUrl) {
    try {
      const buffer = Buffer.from(dataUrl[2].replace(/\s+/g, ""), "base64");
      if (!buffer.length) return null;
      return { kind: "buffer", contentType: dataUrl[1].toLowerCase(), buffer };
    } catch (err) {
      return null;
    }
  }

  if (/^https?:\/\//i.test(text) || text.startsWith("/uploads/")) {
    return { kind: "redirect", location: text };
  }

  return null;
}

function readCachedImage(key) {
  const entry = imageCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    imageCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function cacheImage(key, value) {
  if (!value) return;
  if (imageCache.size >= IMAGE_CACHE_MAX_ENTRIES) {
    const oldestKey = imageCache.keys().next().value;
    if (oldestKey !== undefined) imageCache.delete(oldestKey);
  }
  imageCache.set(key, { value, expiresAt: Date.now() + IMAGE_CACHE_TTL_MS });
}

const IMAGE_QUERY_TIMEOUT_MS = 25000;

async function loadProductImage(id, index) {
  const key = `${id}:${index}`;
  const cached = readCachedImage(key);
  if (cached !== undefined) return cached;
  if (imageCachePromises.has(key)) return imageCachePromises.get(key);

  const promise = (async () => {
    const { rows } = await db.query(
      "SELECT images ->> CAST($2 AS int) AS image FROM products WHERE id = $1",
      [id, index],
      { query_timeout: IMAGE_QUERY_TIMEOUT_MS }
    );
    if (rows.length === 0) return null;

    const parsed = parseStoredImage(rows[0].image);
    cacheImage(key, parsed);
    return parsed;
  })().finally(() => {
    imageCachePromises.delete(key);
  });

  imageCachePromises.set(key, promise);
  return promise;
}

async function sendProductImage(req, res, index) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ message: "Invalid product id." });
  }
  if (!Number.isInteger(index) || index < 0) {
    return res.status(400).json({ message: "Invalid image index." });
  }

  try {
    const image = await loadProductImage(id, index);
    if (!image) {
      res.set("Cache-Control", "no-store");
      return res.status(404).json({ message: "Image not found." });
    }

    res.set("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
    res.set("X-Content-Type-Options", "nosniff");

    if (image.kind === "redirect") {
      return res.redirect(302, image.location);
    }

    res.set("Content-Type", image.contentType);
    res.set("Content-Length", String(image.buffer.length));
    return res.send(image.buffer);
  } catch (err) {
    console.error("Error loading product image:", err);
    const status = isTransientDbError(err) ? 503 : 500;
    res.set("Cache-Control", "no-store");
    res.set("Retry-After", "5");
    return res.status(status).json({
      message:
        status === 503
          ? "Database is waking up or temporarily unavailable."
          : "Failed to load product image.",
    });
  }
}

const LIGHT_PRODUCTS_SQL = `SELECT id, title, brand, price, old_price, sizes, stock,
         size_eu, size_us_uk, insole_cm,
         CASE WHEN jsonb_typeof(images) = 'array' THEN jsonb_array_length(images) ELSE 0 END AS image_count
    FROM products
   ORDER BY created_at DESC`;

const PRODUCT_RETURNING_SQL = `id, title, brand, price, old_price, sizes, stock,
         size_eu, size_us_uk, insole_cm,
         CASE WHEN jsonb_typeof(images) = 'array' THEN jsonb_array_length(images) ELSE 0 END AS image_count`;

async function queryLightProducts() {
  try {
    return await db.query(LIGHT_PRODUCTS_SQL);
  } catch (err) {
    if (!err || err.code !== "42703") throw err;
    await ensureProductColumns();
    return db.query(LIGHT_PRODUCTS_SQL);
  }
}

async function buildProductsPayload() {
  const [productsResult, pendingResult] = await Promise.all([
    queryLightProducts(),
    db.query(
      `SELECT DISTINCT (elem->>'product_id')::int AS pid
       FROM orders, jsonb_array_elements(items) AS elem
       WHERE order_status = 'pending'`
    ).catch(() => ({ rows: [] })),
  ]);

  const rows = productsResult.rows;
  const pendingIds = new Set(
    pendingResult.rows.map((r) => Number(r.pid)).filter((n) => Number.isInteger(n) && n > 0)
  );

  return rows.map((p) => ({
    ...withProductImageMetadata(p),
    has_pending_order: Number(p.stock) > 0 && pendingIds.has(Number(p.id)),
  }));
}

function refreshProductsPayload() {
  if (productsCachePromise) return productsCachePromise;

  const version = productsCacheVersion;
  const cachePromise = buildProductsPayload()
    .then((products) => {
      if (version === productsCacheVersion) {
        productsCache = products;
        productsCacheExpiresAt = Date.now() + PRODUCTS_CACHE_TTL_MS;
      }
      return products;
    })
    .catch((err) => {
      console.error("Error refreshing products cache:", err && err.message ? err.message : err);
      if (productsCache) return productsCache;
      throw err;
    })
    .finally(() => {
      if (productsCachePromise === cachePromise) productsCachePromise = null;
    });

  productsCachePromise = cachePromise;
  return cachePromise;
}

function getProductsPayload() {
  if (productsCache) {
    if (Date.now() >= productsCacheExpiresAt) {
      refreshProductsPayload().catch(() => {});
    }
    return Promise.resolve(productsCache);
  }
  return refreshProductsPayload();
}

function optionalText(value, maxLen = 30) {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, maxLen) : null;
}

function optionalPrice(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

router.get("/", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const products = await getProductsPayload();
    res.json({ products });
  } catch (err) {
    console.error("Error fetching products:", err);
    const status = isTransientDbError(err) ? 503 : 500;
    res.set("Retry-After", "5");
    res.status(status).json({
      products: [],
      message:
        status === 503
          ? "Database is waking up or temporarily unavailable. Please retry."
          : "Failed to fetch products.",
      retryable: status === 503,
    });
  }
});

router.get("/:id/image", (req, res) => {
  return sendProductImage(req, res, 0);
});

router.get("/:id/image/:index", (req, res) => {
  const index = Number(req.params.index);
  return sendProductImage(req, res, index);
});

router.post("/", authenticate, uploadProductImages, inspectProductImages, async (req, res) => {
  try {
    await ensureProductColumns();
    const title = String(req.body.title || "").trim();
    const brand = String(req.body.brand || "").trim();

    if (!title || !brand) {
      throw httpError(400, "title and brand are required.");
    }

    const grossPrice = req.body.price;
    if (grossPrice === undefined || grossPrice === null || grossPrice === "") {
      throw httpError(400, "price is required.");
    }

    const numericPrice = Number(grossPrice);
    if (isNaN(numericPrice) || numericPrice < 0) {
      throw httpError(400, "price must be a positive number.");
    }

    const oldPrice = optionalPrice(req.body.old_price);
    const sizes = parseSizes(req.body.sizes);
    const sizeEu = optionalText(req.body.size_eu);
    const sizeUsUk = optionalText(req.body.size_us_uk);
    const insoleCm = optionalText(req.body.insole_cm);
    const images = [];
    for (const file of Array.isArray(req.files) ? req.files : []) {
      const dataUrl = fileToDataUrl(file);
      if (dataUrl) images.push(dataUrl);
    }
    const stockVal = req.body.stock;
    const stock = stockVal === undefined || stockVal === null || stockVal === ""
      ? 1
      : (String(stockVal).toLowerCase() === "out" || String(stockVal) === "0" || String(stockVal).toLowerCase() === "false" ? 0 : 1);

    const { rows } = await db.query(
      `INSERT INTO products (title, brand, price, images, sizes, stock, size_eu, size_us_uk, insole_cm, old_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING ${PRODUCT_RETURNING_SQL}`,
      [title, brand, numericPrice, JSON.stringify(images), JSON.stringify(sizes), stock, sizeEu, sizeUsUk, insoleCm, oldPrice]
    );
    clearProductsCache();
    res.status(201).json({ product: withProductImageMetadata(rows[0]) });
  } catch (err) {
    console.error("Error creating product:", err);
    const statusCode = err && err.statusCode ? err.statusCode : 500;
    const message = err && err.message ? err.message : "Failed to create product.";
    res.status(statusCode).json({ message });
  }
});

router.put("/:id", authenticate, uploadProductImages, inspectProductImages, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ message: "Invalid product id." });
  }

  try {
    await ensureProductColumns();
    const title = String(req.body.title || "").trim();
    const brand = String(req.body.brand || "").trim();

    if (!title || !brand) {
      throw httpError(400, "title and brand are required.");
    }

    const grossPrice = req.body.price;
    if (grossPrice === undefined || grossPrice === null || grossPrice === "") {
      throw httpError(400, "price is required.");
    }

    const numericPrice = Number(grossPrice);
    if (isNaN(numericPrice) || numericPrice < 0) {
      throw httpError(400, "price must be a positive number.");
    }

    const sizes = parseSizes(req.body.sizes);

    const { rows: existing } = await db.query(
      "SELECT images, stock, size_eu, size_us_uk, insole_cm, old_price FROM products WHERE id = $1",
      [id]
    );
    if (existing.length === 0) {
      throw httpError(404, "Product not found.");
    }

    let images = Array.isArray(existing[0].images) ? existing[0].images.slice() : [];
    if (Array.isArray(req.files) && req.files.length > 0) {
      images = [];
      for (const file of req.files) {
        const dataUrl = fileToDataUrl(file);
        if (dataUrl) images.push(dataUrl);
      }
    }

    const stockVal = req.body.stock;
    const stock = stockVal === undefined || stockVal === null || stockVal === ""
      ? Number(existing[0].stock) || 0
      : (String(stockVal).toLowerCase() === "out" || String(stockVal) === "0" || String(stockVal).toLowerCase() === "false" ? 0 : 1);

    const sizeEu = req.body.size_eu === undefined
      ? optionalText(existing[0].size_eu)
      : optionalText(req.body.size_eu);
    const sizeUsUk = req.body.size_us_uk === undefined
      ? optionalText(existing[0].size_us_uk)
      : optionalText(req.body.size_us_uk);
    const insoleCm = req.body.insole_cm === undefined
      ? optionalText(existing[0].insole_cm)
      : optionalText(req.body.insole_cm);
    const oldPrice = req.body.old_price === undefined
      ? optionalPrice(existing[0].old_price)
      : optionalPrice(req.body.old_price);

    const { rows } = await db.query(
      `UPDATE products
       SET title = $1, brand = $2, price = $3, images = $4, sizes = $5, stock = $6,
           size_eu = $7, size_us_uk = $8, insole_cm = $9, old_price = $10
       WHERE id = $11
       RETURNING ${PRODUCT_RETURNING_SQL}`,
      [title, brand, numericPrice, JSON.stringify(images), JSON.stringify(sizes), stock, sizeEu, sizeUsUk, insoleCm, oldPrice, id]
    );
    clearProductsCache();
    res.json({ product: withProductImageMetadata(rows[0]) });
  } catch (err) {
    console.error("Error updating product:", err);
    const statusCode = err && err.statusCode ? err.statusCode : 500;
    const message = err && err.message ? err.message : "Failed to update product.";
    res.status(statusCode).json({ message });
  }
});

router.delete("/:id", authenticate, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ message: "Invalid product id." });
  }

  try {
    const { rows } = await db.query("SELECT id FROM products WHERE id = $1", [id]);
    if (rows.length === 0) {
      return res.status(404).json({ message: "Product not found." });
    }

    await db.query("DELETE FROM products WHERE id = $1", [id]);

    clearProductsCache();
    res.json({ message: "Product deleted." });
  } catch (err) {
    console.error("Error deleting product:", err);
    res.status(500).json({ message: "Failed to delete product." });
  }
});

module.exports = router;
module.exports.warmProductsCache = getProductsPayload;