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
let productsCache = null;
let productsCacheExpiresAt = 0;
let productsCachePromise = null;
let productsCacheVersion = 0;

function clearProductsCache() {
  productsCacheVersion++;
  productsCache = null;
  productsCacheExpiresAt = 0;
  productsCachePromise = null;
}

async function buildProductsPayload() {
  await ensureProductColumns();
  const { rows } = await db.query(
    `SELECT id, title, brand, price, old_price, images, sizes, stock,
            size_eu, size_us_uk, insole_cm
       FROM products
      ORDER BY created_at DESC`
  );

  let pendingIds = new Set();
  try {
    const pending = await db.query(
      `SELECT DISTINCT (elem->>'product_id')::int AS pid
       FROM orders, jsonb_array_elements(items) AS elem
       WHERE order_status = 'pending'`
    );
    pendingIds = new Set(
      pending.rows.map((r) => Number(r.pid)).filter((n) => Number.isInteger(n) && n > 0)
    );
  } catch (e) {
    pendingIds = new Set();
  }

  return rows.map((p) => ({
    ...p,
    has_pending_order: Number(p.stock) > 0 && pendingIds.has(Number(p.id)),
  }));
}

function getProductsPayload() {
  const now = Date.now();
  if (productsCache && now < productsCacheExpiresAt) return Promise.resolve(productsCache);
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
      if (productsCache) return productsCache;
      throw err;
    })
    .finally(() => {
      if (productsCachePromise === cachePromise) productsCachePromise = null;
    });

  productsCachePromise = cachePromise;
  return cachePromise;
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
  try {
    const products = await getProductsPayload();
    res.set("Cache-Control", "no-store");
    res.json({ products });
  } catch (err) {
    console.error("Error fetching products:", err);
    res.status(500).json({ message: "Failed to fetch products." });
  }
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
       RETURNING *`,
      [title, brand, numericPrice, JSON.stringify(images), JSON.stringify(sizes), stock, sizeEu, sizeUsUk, insoleCm, oldPrice]
    );
    clearProductsCache();
    res.status(201).json({ product: rows[0] });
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
       RETURNING *`,
      [title, brand, numericPrice, JSON.stringify(images), JSON.stringify(sizes), stock, sizeEu, sizeUsUk, insoleCm, oldPrice, id]
    );
    clearProductsCache();
    res.json({ product: rows[0] });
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