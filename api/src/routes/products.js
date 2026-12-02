import express from 'express';
import multer from 'multer';
import crypto from 'crypto';
import { S3Client, PutObjectCommand, DeleteObjectCommand, CopyObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { requireInvoicingPermission } from '../middleware/invoicingAuth.js';

const s3Client = new S3Client({
  region: process.env.AWS_REGION || 'us-east-1'
});

const BUCKET_NAME = process.env.S3_DOCUMENTS_BUCKET;

// Configure multer for memory storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB
});

const ALLOWED_ATTACHMENT_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/jpg'
];

export function createProductsRouter(prisma) {
  const router = express.Router();

  // GET /products - List all products with filters
  router.get('/', requireInvoicingPermission('VIEW_PRODUCTS'), async (req, res) => {
    try {
      const { search, category, isActive, includeInactive } = req.query;

      let where = {};

      // By default, only show active products unless includeInactive is true
      if (includeInactive !== 'true') {
        where.isActive = true;
      } else if (isActive !== undefined) {
        where.isActive = isActive === 'true';
      }

      // Category filter
      if (category) {
        where.category = category;
      }

      // Search filter
      if (search) {
        where.OR = [
          { sku: { contains: search , mode: 'insensitive'} },
          { name: { contains: search , mode: 'insensitive'} },
          { description: { contains: search , mode: 'insensitive'} },
          { modelNumber: { contains: search , mode: 'insensitive'} }
        ];
      }

      const products = await prisma.product.findMany({
        where,
        include: {
          attachments: {
            orderBy: { sortOrder: 'asc' }
          },
          _count: {
            select: { bundleItems: true }
          }
        },
        orderBy: { name: 'asc' }
      });

      // Calculate margin for each product
      const productsWithMargin = products.map(product => {
        let margin = null;
        let marginPercent = null;
        if (product.price && product.cost) {
          margin = product.price - product.cost;
          marginPercent = ((margin / product.price) * 100).toFixed(2);
        }
        return {
          ...product,
          margin,
          marginPercent,
          bundleCount: product._count.bundleItems
        };
      });

      res.json(productsWithMargin);
    } catch (error) {
      console.error('GET /products error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // GET /products/categories - Get list of categories
  router.get('/categories', requireInvoicingPermission('VIEW_PRODUCTS'), async (req, res) => {
    try {
      const categories = await prisma.product.findMany({
        where: { category: { not: null } },
        select: { category: true },
        distinct: ['category']
      });
      res.json(categories.map(c => c.category).filter(Boolean).sort());
    } catch (error) {
      console.error('GET /products/categories error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // GET /products/search/autocomplete - Quick search for dropdowns
  router.get('/search/autocomplete', requireInvoicingPermission('VIEW_PRODUCTS'), async (req, res) => {
    try {
      const { q, limit = 50 } = req.query;

      // Allow single character search, return empty only if no query
      if (!q || q.length < 1) {
        return res.json([]);
      }

      const products = await prisma.product.findMany({
        where: {
          isActive: true,
          OR: [
            { sku: { contains: q , mode: 'insensitive'} },
            { name: { contains: q , mode: 'insensitive'} },
            { modelNumber: { contains: q , mode: 'insensitive'} }
          ]
        },
        select: {
          id: true,
          sku: true,
          name: true,
          price: true,
          cost: true,
          category: true,
          description: true
        },
        take: parseInt(limit),
        orderBy: { name: 'asc' }
      });

      // Format for autocomplete
      const results = products.map(p => ({
        id: p.id,
        value: p.id,
        label: `${p.sku} - ${p.name}`,
        sku: p.sku,
        name: p.name,
        price: p.price,
        cost: p.cost,
        category: p.category,
        description: p.description
      }));

      res.json(results);
    } catch (error) {
      console.error('GET /products/search/autocomplete error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // GET /products/:id - Get single product with attachments
  router.get('/:id', requireInvoicingPermission('VIEW_PRODUCTS'), async (req, res) => {
    try {
      const product = await prisma.product.findUnique({
        where: { id: req.params.id },
        include: {
          attachments: {
            orderBy: { sortOrder: 'asc' }
          },
          bundleItems: {
            include: {
              bundle: {
                select: { id: true, sku: true, name: true, isActive: true }
              }
            }
          }
        }
      });

      if (!product) {
        return res.status(404).json({ error: 'Product not found' });
      }

      // Calculate margin
      let margin = null;
      let marginPercent = null;
      if (product.price && product.cost) {
        margin = product.price - product.cost;
        marginPercent = ((margin / product.price) * 100).toFixed(2);
      }

      res.json({
        ...product,
        margin,
        marginPercent
      });
    } catch (error) {
      console.error('GET /products/:id error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // POST /products - Create new product
  router.post('/', requireInvoicingPermission('CREATE_PRODUCT'), async (req, res) => {
    try {
      const {
        sku,
        name,
        description,
        modelNumber,
        price,
        cost,
        category,
        taxable
      } = req.body;

      // Validation
      if (!sku || !name) {
        return res.status(400).json({ error: 'SKU and name are required' });
      }

      // Check for duplicate SKU
      const existing = await prisma.product.findUnique({
        where: { sku }
      });

      if (existing) {
        return res.status(400).json({ error: 'A product with this SKU already exists' });
      }

      const product = await prisma.product.create({
        data: {
          sku,
          name,
          itemName: name,
          productServiceName: name,
          description,
          salesDescription: description,
          modelNumber,
          price: price ? parseFloat(price) : 0,
          cost: cost ? parseFloat(cost) : null,
          category,
          taxable: taxable !== false,
          isActive: true
        },
        include: {
          attachments: true
        }
      });

      // Calculate margin
      let margin = null;
      let marginPercent = null;
      if (product.price && product.cost) {
        margin = product.price - product.cost;
        marginPercent = ((margin / product.price) * 100).toFixed(2);
      }

      res.status(201).json({
        ...product,
        margin,
        marginPercent
      });
    } catch (error) {
      console.error('POST /products error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // PATCH /products/:id - Update product
  router.patch('/:id', requireInvoicingPermission('EDIT_PRODUCT'), async (req, res) => {
    try {
      const existing = await prisma.product.findUnique({
        where: { id: req.params.id }
      });

      if (!existing) {
        return res.status(404).json({ error: 'Product not found' });
      }

      // Whitelist allowed fields to prevent Prisma errors
      const allowedFields = [
        'sku', 'name', 'description', 'modelNumber',
        'price', 'cost', 'category', 'taxable', 'isActive'
      ];

      const updateData = {};
      for (const field of allowedFields) {
        if (req.body[field] !== undefined) {
          updateData[field] = req.body[field];
        }
      }

      console.log('[Products PATCH] Received:', req.body);
      console.log('[Products PATCH] Updating with:', updateData);

      // Handle numeric fields
      if (updateData.price !== undefined) {
        updateData.price = updateData.price ? parseFloat(updateData.price) : 0;
      }
      if (updateData.cost !== undefined) {
        updateData.cost = updateData.cost ? parseFloat(updateData.cost) : null;
      }

      // Keep backwards compatibility fields in sync
      if (updateData.name !== undefined) {
        updateData.itemName = updateData.name;
        updateData.productServiceName = updateData.name;
      }
      if (updateData.description !== undefined) {
        updateData.salesDescription = updateData.description;
      }

      // Check for duplicate SKU if changing
      if (updateData.sku && updateData.sku !== existing.sku) {
        const duplicate = await prisma.product.findUnique({
          where: { sku: updateData.sku }
        });
        if (duplicate) {
          return res.status(400).json({ error: 'A product with this SKU already exists' });
        }
      }

      const product = await prisma.product.update({
        where: { id: req.params.id },
        data: updateData,
        include: {
          attachments: {
            orderBy: { sortOrder: 'asc' }
          }
        }
      });

      // Calculate margin
      let margin = null;
      let marginPercent = null;
      if (product.price && product.cost) {
        margin = product.price - product.cost;
        marginPercent = ((margin / product.price) * 100).toFixed(2);
      }

      res.json({
        ...product,
        margin,
        marginPercent
      });
    } catch (error) {
      console.error('PATCH /products/:id error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // DELETE /products/:id - Deactivate (soft) or permanently delete (?force=true)
  router.delete('/:id', requireInvoicingPermission('DELETE_PRODUCT'), async (req, res) => {
    try {
      const force = req.query.force === 'true';

      const product = await prisma.product.findUnique({
        where: { id: req.params.id },
        include: { bundleItems: true, attachments: true }
      });

      if (!product) {
        return res.status(404).json({ error: 'Product not found' });
      }

      if (force) {
        // Check if referenced in estimate or invoice line items
        let usageCount = 0;
        try { usageCount += await prisma.estimateItem.count({ where: { productId: req.params.id } }); } catch {}
        try { usageCount += await prisma.invoiceItem.count({ where: { productId: req.params.id } }); } catch {}

        if (usageCount > 0) {
          return res.status(400).json({
            error: `Cannot permanently delete: this product appears in ${usageCount} estimate or invoice line item(s). Deactivate it instead.`
          });
        }

        // Delete S3 attachments
        for (const att of product.attachments) {
          try {
            await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: att.s3Key }));
          } catch (s3Err) {
            console.error('S3 delete error (continuing):', s3Err);
          }
        }

        // Hard delete — cascade removes attachments and bundleItems
        await prisma.product.delete({ where: { id: req.params.id } });
        return res.json({ message: 'Product permanently deleted' });
      }

      // Soft delete (deactivate)
      if (product.bundleItems.length > 0) {
        const updated = await prisma.product.update({
          where: { id: req.params.id },
          data: { isActive: false }
        });
        return res.json({
          message: 'Product deactivated (used in bundles)',
          product: updated,
          warning: `Product is used in ${product.bundleItems.length} bundle(s)`
        });
      }

      const updated = await prisma.product.update({
        where: { id: req.params.id },
        data: { isActive: false }
      });

      res.json({ message: 'Product deactivated', product: updated });
    } catch (error) {
      console.error('DELETE /products/:id error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Everything that still points at a product. Any entry blocks a permanent delete.
  async function findProductBlockers(productId) {
    const [bundleItems, estimateItems, invoiceItems, templateItems] = await Promise.all([
      prisma.bundleItem.findMany({ where: { productId }, select: { bundle: { select: { id: true, sku: true, name: true } } } }),
      prisma.estimateItem.findMany({ where: { productId }, select: { estimate: { select: { id: true, estimateNumber: true, isDeleted: true } } } }),
      prisma.invoiceItem.findMany({ where: { productId }, select: { invoice: { select: { id: true, invoiceNumber: true, isDeleted: true } } } }),
      prisma.estimateTemplateItem.findMany({ where: { productId }, select: { template: { select: { id: true, name: true } } } }),
    ]);
    const uniq = (rows, key) => [...new Map(rows.filter(Boolean).map(r => [r[key], r])).values()];
    const blockers = [];
    const bundles = uniq(bundleItems.map(b => b.bundle), 'id');
    if (bundles.length) blockers.push({ type: 'bundle', count: bundles.length, records: bundles.map(b => ({ id: b.id, sku: b.sku, name: b.name })) });
    const estimates = uniq(estimateItems.map(e => e.estimate), 'id');
    if (estimates.length) blockers.push({ type: 'estimate', count: estimates.length, records: estimates.map(e => ({ id: e.id, number: e.estimateNumber, deleted: e.isDeleted || undefined })) });
    const invoices = uniq(invoiceItems.map(i => i.invoice), 'id');
    if (invoices.length) blockers.push({ type: 'invoice', count: invoices.length, records: invoices.map(i => ({ id: i.id, number: i.invoiceNumber, deleted: i.isDeleted || undefined })) });
    const templates = uniq(templateItems.map(t => t.template), 'id');
    if (templates.length) blockers.push({ type: 'estimateTemplate', count: templates.length, records: templates.map(t => ({ id: t.id, name: t.name })) });
    return blockers;
  }

  // POST /products/:id/permanent-delete - Permanently delete a product and its own attachments.
  // Body { confirm: true } performs the delete; without it this only previews.
  // Refuses (409) while any bundle, estimate, invoice or estimate template references the product.
  // Stored files still referenced by another product or bundle attachment are kept.
  // The soft delete (DELETE /products/:id) is unchanged.
  router.post('/:id/permanent-delete', requireInvoicingPermission('DELETE_PRODUCT'), async (req, res) => {
    try {
      const { id } = req.params;
      const confirm = req.body?.confirm === true;

      const product = await prisma.product.findUnique({ where: { id }, include: { attachments: true } });
      if (!product) return res.status(404).json({ error: 'Product not found' });

      const blockers = await findProductBlockers(id);
      const summary = { productId: product.id, sku: product.sku, name: product.name, attachmentCount: product.attachments.length };

      if (blockers.length) {
        return res.status(409).json({
          ...summary, deleted: false, blockers,
          error: 'Product is still referenced and was not deleted. Remove it from these records first, or deactivate it instead.',
        });
      }
      if (!confirm) {
        return res.json({ ...summary, deleted: false, preview: true, blockers: [], message: 'No blockers. Send confirm: true to permanently delete.' });
      }

      // Files another product or bundle still points at must survive.
      const keys = [...new Set(product.attachments.map(a => a.s3Key))];
      const [otherProductRefs, bundleRefs] = await Promise.all([
        prisma.productAttachment.findMany({ where: { s3Key: { in: keys }, productId: { not: id } }, select: { s3Key: true } }),
        prisma.bundleAttachment.findMany({ where: { s3Key: { in: keys } }, select: { s3Key: true } }),
      ]);
      const shared = new Set([...otherProductRefs, ...bundleRefs].map(r => r.s3Key));

      const attachmentsDeleted = await prisma.$transaction(async (tx) => {
        const del = await tx.productAttachment.deleteMany({ where: { productId: id } });
        await tx.product.delete({ where: { id } });
        return del.count;
      });

      let filesDeleted = 0;
      const fileErrors = [];
      for (const key of keys) {
        if (shared.has(key)) continue;
        try {
          await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
          filesDeleted++;
        } catch (s3Err) {
          console.error('S3 delete error (continuing):', key, s3Err);
          fileErrors.push({ key, error: s3Err.message });
        }
      }

      console.log(`[Products] Permanently deleted ${product.sku} (${id}) by ${req.user?.email || req.user?.name || 'unknown'}`);
      res.json({
        ...summary, deleted: true, blockers: [],
        attachmentsDeleted, filesDeleted, filesKeptShared: shared.size,
        ...(fileErrors.length ? { fileErrors } : {}),
      });
    } catch (error) {
      console.error('POST /products/:id/permanent-delete error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // POST /products/:id/attachments - Upload attachment to S3
  router.post('/:id/attachments', requireInvoicingPermission('MANAGE_PRODUCT_ATTACHMENTS'), upload.single('file'), async (req, res) => {
    try {
      const { id } = req.params;
      const file = req.file;
      const { includeInEstimate, includeInInvoice, isPrimary } = req.body;

      // Validate product exists
      const product = await prisma.product.findUnique({
        where: { id }
      });

      if (!product) {
        return res.status(404).json({ error: 'Product not found' });
      }

      // Validate file
      if (!file) {
        return res.status(400).json({ error: 'No file provided' });
      }

      if (!ALLOWED_ATTACHMENT_TYPES.includes(file.mimetype)) {
        return res.status(400).json({ error: 'File type not allowed. Allowed: PDF, JPG, PNG, WEBP' });
      }

      // Generate S3 key
      const uniqueId = crypto.randomBytes(16).toString('hex');
      const timestamp = Date.now();
      const extension = file.originalname.split('.').pop().toLowerCase();
      const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      const s3Key = `products/${id}/${timestamp}-${uniqueId}.${extension}`;

      // Upload to S3
      const command = new PutObjectCommand({
        Bucket: BUCKET_NAME,
        Key: s3Key,
        Body: file.buffer,
        ContentType: file.mimetype,
        Metadata: {
          'original-name': sanitizedName,
          'product-id': id,
          'uploaded-by': req.user.name || 'unknown'
        }
      });

      await s3Client.send(command);

      // Get current max sortOrder
      const maxSort = await prisma.productAttachment.aggregate({
        where: { productId: id },
        _max: { sortOrder: true }
      });
      const nextSortOrder = (maxSort._max.sortOrder || 0) + 1;

      // If setting as primary, unset other primaries
      if (isPrimary === 'true' || isPrimary === true) {
        await prisma.productAttachment.updateMany({
          where: { productId: id, isPrimary: true },
          data: { isPrimary: false }
        });
      }

      // Save attachment record
      const attachment = await prisma.productAttachment.create({
        data: {
          productId: id,
          filename: sanitizedName,
          s3Key,
          fileSize: file.size,
          mimeType: file.mimetype,
          includeInEstimate: includeInEstimate !== 'false',
          includeInInvoice: includeInInvoice === 'true',
          isPrimary: isPrimary === 'true' || isPrimary === true,
          sortOrder: nextSortOrder
        }
      });

      res.status(201).json({
        message: 'Attachment uploaded successfully',
        attachment: {
          ...attachment,
          s3Url: `https://${BUCKET_NAME}.s3.${process.env.AWS_REGION || 'us-east-1'}.amazonaws.com/${s3Key}`
        }
      });
    } catch (error) {
      console.error('POST /products/:id/attachments error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // POST /products/:id/attachments/copy - Copy attachments from another product
  // or bundle into this product, inside S3 (no public download needed).
  // Body: { sourceProductId | sourceBundleId, attachmentIds?, preserveSettings = true, skipDuplicates = true }
  // Each copy is a new S3 object, so deleting the original later does not affect it.
  router.post('/:id/attachments/copy', requireInvoicingPermission('MANAGE_PRODUCT_ATTACHMENTS'), async (req, res) => {
    try {
      const { id } = req.params;
      const { sourceProductId, sourceBundleId, attachmentIds } = req.body || {};
      const preserveSettings = req.body?.preserveSettings !== false;
      const skipDuplicates = req.body?.skipDuplicates !== false;

      if (!!sourceProductId === !!sourceBundleId) {
        return res.status(400).json({ error: 'Provide exactly one of sourceProductId or sourceBundleId' });
      }
      if (sourceProductId && sourceProductId === id) {
        return res.status(400).json({ error: 'Source and destination are the same product' });
      }

      const dest = await prisma.product.findUnique({ where: { id }, include: { attachments: true } });
      if (!dest) return res.status(404).json({ error: 'Destination product not found' });

      let sourceAttachments;
      if (sourceProductId) {
        const src = await prisma.product.findUnique({ where: { id: sourceProductId }, include: { attachments: { orderBy: { sortOrder: 'asc' } } } });
        if (!src) return res.status(404).json({ error: 'Source product not found' });
        sourceAttachments = src.attachments;
      } else {
        const src = await prisma.bundle.findUnique({ where: { id: sourceBundleId }, include: { attachments: { orderBy: { sortOrder: 'asc' } } } });
        if (!src) return res.status(404).json({ error: 'Source bundle not found' });
        sourceAttachments = src.attachments;
      }

      if (Array.isArray(attachmentIds) && attachmentIds.length > 0) {
        const wanted = new Set(attachmentIds);
        const unknown = attachmentIds.filter(a => !sourceAttachments.some(s => s.id === a));
        if (unknown.length) return res.status(400).json({ error: `Attachment(s) not on the source: ${unknown.join(', ')}` });
        sourceAttachments = sourceAttachments.filter(a => wanted.has(a.id));
      }

      const existing = [...dest.attachments];
      let hasPrimary = existing.some(a => a.isPrimary);
      const maxSort = existing.reduce((m, a) => Math.max(m, a.sortOrder || 0), 0);
      let nextSort = maxSort + 1;

      const copied = [], skipped = [], failed = [];

      for (const att of sourceAttachments) {
        if (skipDuplicates && existing.some(e => e.filename === att.filename && e.fileSize === att.fileSize)) {
          skipped.push({ sourceAttachmentId: att.id, filename: att.filename, reason: 'Already on this product (same name and size)' });
          continue;
        }
        const extension = (att.s3Key.split('.').pop() || 'bin').toLowerCase();
        const newKey = `products/${id}/${Date.now()}-${crypto.randomBytes(16).toString('hex')}.${extension}`;
        try {
          try {
            await s3Client.send(new CopyObjectCommand({
              Bucket: BUCKET_NAME,
              Key: newKey,
              CopySource: encodeURI(`${BUCKET_NAME}/${att.s3Key}`),
              ContentType: att.mimeType,
              MetadataDirective: 'REPLACE',
              Metadata: { 'original-name': att.filename, 'product-id': id, 'copied-from': att.s3Key, 'uploaded-by': req.user?.name || 'unknown' },
            }));
          } catch (copyErr) {
            // Fall back to read + write if the server role may not CopyObject.
            const obj = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: att.s3Key }));
            const body = Buffer.from(await obj.Body.transformToByteArray());
            await s3Client.send(new PutObjectCommand({
              Bucket: BUCKET_NAME, Key: newKey, Body: body, ContentType: att.mimeType,
              Metadata: { 'original-name': att.filename, 'product-id': id, 'copied-from': att.s3Key, 'uploaded-by': req.user?.name || 'unknown' },
            }));
          }

          const makePrimary = preserveSettings && att.isPrimary === true && !hasPrimary;
          const row = await prisma.productAttachment.create({
            data: {
              productId: id,
              filename: att.filename,
              s3Key: newKey,
              fileSize: att.fileSize,
              mimeType: att.mimeType,
              includeInEstimate: preserveSettings ? att.includeInEstimate !== false : true,
              includeInInvoice: preserveSettings ? att.includeInInvoice === true : false,
              isPrimary: makePrimary,
              sortOrder: nextSort++,
            },
          });
          if (makePrimary) hasPrimary = true;
          existing.push(row);
          copied.push({
            ...row,
            sourceAttachmentId: att.id,
            s3Url: `https://${BUCKET_NAME}.s3.${process.env.AWS_REGION || 'us-east-1'}.amazonaws.com/${newKey}`,
          });
        } catch (err) {
          console.error('Attachment copy failed:', att.s3Key, err);
          failed.push({ sourceAttachmentId: att.id, filename: att.filename, error: err.message });
        }
      }

      res.status(failed.length && !copied.length ? 500 : 201).json({
        productId: id,
        source: sourceProductId ? { type: 'product', id: sourceProductId } : { type: 'bundle', id: sourceBundleId },
        copiedCount: copied.length, skippedCount: skipped.length, failedCount: failed.length,
        copied, skipped, failed,
      });
    } catch (error) {
      console.error('POST /products/:id/attachments/copy error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // GET /products/:id/attachments - List attachments
  router.get('/:id/attachments', requireInvoicingPermission('VIEW_PRODUCTS'), async (req, res) => {
    try {
      const attachments = await prisma.productAttachment.findMany({
        where: { productId: req.params.id },
        orderBy: { sortOrder: 'asc' }
      });

      // Add S3 URLs
      const attachmentsWithUrls = attachments.map(att => ({
        ...att,
        s3Url: `https://${BUCKET_NAME}.s3.${process.env.AWS_REGION || 'us-east-1'}.amazonaws.com/${att.s3Key}`
      }));

      res.json(attachmentsWithUrls);
    } catch (error) {
      console.error('GET /products/:id/attachments error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // PATCH /products/:id/attachments/:attachmentId - Update attachment metadata
  router.patch('/:id/attachments/:attachmentId', requireInvoicingPermission('MANAGE_PRODUCT_ATTACHMENTS'), async (req, res) => {
    try {
      const { id, attachmentId } = req.params;
      const { includeInEstimate, includeInInvoice, isPrimary, sortOrder } = req.body;

      const attachment = await prisma.productAttachment.findFirst({
        where: { id: attachmentId, productId: id }
      });

      if (!attachment) {
        return res.status(404).json({ error: 'Attachment not found' });
      }

      // If setting as primary, unset other primaries
      if (isPrimary === true) {
        await prisma.productAttachment.updateMany({
          where: { productId: id, isPrimary: true, id: { not: attachmentId } },
          data: { isPrimary: false }
        });
      }

      const updateData = {};
      if (includeInEstimate !== undefined) updateData.includeInEstimate = includeInEstimate;
      if (includeInInvoice !== undefined) updateData.includeInInvoice = includeInInvoice;
      if (isPrimary !== undefined) updateData.isPrimary = isPrimary;
      if (sortOrder !== undefined) updateData.sortOrder = parseInt(sortOrder);

      const updated = await prisma.productAttachment.update({
        where: { id: attachmentId },
        data: updateData
      });

      res.json({
        ...updated,
        s3Url: `https://${BUCKET_NAME}.s3.${process.env.AWS_REGION || 'us-east-1'}.amazonaws.com/${updated.s3Key}`
      });
    } catch (error) {
      console.error('PATCH /products/:id/attachments/:attachmentId error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // DELETE /products/:id/attachments/:attachmentId - Remove attachment
  router.delete('/:id/attachments/:attachmentId', requireInvoicingPermission('MANAGE_PRODUCT_ATTACHMENTS'), async (req, res) => {
    try {
      const { id, attachmentId } = req.params;

      const attachment = await prisma.productAttachment.findFirst({
        where: { id: attachmentId, productId: id }
      });

      if (!attachment) {
        return res.status(404).json({ error: 'Attachment not found' });
      }

      // Delete from S3
      try {
        const deleteCommand = new DeleteObjectCommand({
          Bucket: BUCKET_NAME,
          Key: attachment.s3Key
        });
        await s3Client.send(deleteCommand);
      } catch (s3Error) {
        console.error('S3 delete error (continuing):', s3Error);
      }

      // Delete from database
      await prisma.productAttachment.delete({
        where: { id: attachmentId }
      });

      res.json({ message: 'Attachment deleted successfully' });
    } catch (error) {
      console.error('DELETE /products/:id/attachments/:attachmentId error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  return router;
}
