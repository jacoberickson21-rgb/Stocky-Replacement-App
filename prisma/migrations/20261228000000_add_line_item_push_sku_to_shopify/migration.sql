-- AlterTable (additive only: new column with a default, no data changed)
ALTER TABLE "InvoiceLineItem" ADD COLUMN     "pushSkuToShopify" BOOLEAN NOT NULL DEFAULT false;
