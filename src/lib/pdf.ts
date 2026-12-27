import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export interface QuoteCartItemInput {
  product_id?: number | null;
  name: string;
  brand?: string;
  price?: number | null;
  qty: number;
}

export interface QuotePdfInput {
  customer_name?: string;
  phone?: string;
  notes?: string;
  items: QuoteCartItemInput[];
}

const MM_TO_PT = 2.83465;
const mm = (v: number) => v * MM_TO_PT;

export function sanitizeWinAnsi(input: unknown): string {
  if (input === null || input === undefined) return "";
  let s = String(input)
    .replace(/\u20B9/g, "Rs.")
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/\u2026/g, "...")
    .replace(/[\u2022\u00B7]/g, "-")
    .replace(/\u00A0/g, " ")
    .replace(/[\r\n\t]+/g, " ");

  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) {
      out += ch;
    }
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

function formatInr(val: number): string {
  return sanitizeWinAnsi(Math.round(val).toLocaleString("en-IN"));
}

export async function generateQuotePdfBytes(payload: QuotePdfInput): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontOblique = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);

  // A4: 210mm x 297mm = 595.28 x 841.89 pt
  const width = 595.28;
  const height = 841.89;
  let page = pdfDoc.addPage([width, height]);

  const darkSlate = rgb(0.059, 0.09, 0.165); // #0f172a
  const skyBlue = rgb(0.22, 0.741, 0.973); // #38bdf8
  const skyDark = rgb(0.012, 0.412, 0.631); // #0369a1
  const skyLight = rgb(0.878, 0.949, 0.996); // #e0f2fe
  const slate600 = rgb(0.278, 0.333, 0.412); // #475569
  const slate500 = rgb(0.392, 0.455, 0.545); // #64748b
  const borderGray = rgb(0.886, 0.91, 0.941); // #e2e8f0
  const accentBlue = rgb(0.008, 0.518, 0.78); // #0284c7
  const white = rgb(1, 1, 1);

  // Header band
  page.drawRectangle({
    x: 0,
    y: height - mm(34),
    width,
    height: mm(34),
    color: darkSlate,
  });
  page.drawText("DEEP COMPUTERS & TELECOM", {
    x: mm(18),
    y: height - mm(15),
    size: 18,
    font: fontBold,
    color: skyBlue,
  });
  page.drawText("Authorized Partner Since 1999  |  Ramnagar, Uttarakhand", {
    x: mm(18),
    y: height - mm(22),
    size: 9.5,
    font: fontRegular,
    color: white,
  });
  page.drawText(
    "WhatsApp / Call: +91 99270 79209, +91 82187 62210  |  0% Bajaj Finserv EMI Available",
    {
      x: mm(18),
      y: height - mm(27.5),
      size: 9.5,
      font: fontRegular,
      color: white,
    }
  );

  // Title & Customer Info
  let y = height - mm(46);
  page.drawText("ESTIMATE / QUOTATION", {
    x: mm(18),
    y,
    size: 13,
    font: fontBold,
    color: darkSlate,
  });

  const dateStr = sanitizeWinAnsi(
    `Date: ${new Date().toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    })}`
  );
  const dateWidth = fontRegular.widthOfTextAtSize(dateStr, 9.5);
  page.drawText(dateStr, {
    x: width - mm(18) - dateWidth,
    y,
    size: 9.5,
    font: fontRegular,
    color: slate600,
  });

  y -= mm(8);
  const safeCustomerName = sanitizeWinAnsi(payload.customer_name) || "Valued Customer";
  const customerLine = sanitizeWinAnsi(`Customer: ${safeCustomerName}`).slice(0, 80);
  page.drawText(customerLine, {
    x: mm(18),
    y,
    size: 9.5,
    font: fontRegular,
    color: darkSlate,
  });
  const safePhone = sanitizeWinAnsi(payload.phone);
  if (safePhone) {
    const phoneStr = sanitizeWinAnsi(`Phone: ${safePhone}`).slice(0, 40);
    const phoneWidth = fontRegular.widthOfTextAtSize(phoneStr, 9.5);
    page.drawText(phoneStr, {
      x: width - mm(18) - phoneWidth,
      y,
      size: 9.5,
      font: fontRegular,
      color: darkSlate,
    });
  }

  // Table header
  y -= mm(10);
  page.drawRectangle({
    x: mm(18),
    y: y - mm(2),
    width: width - mm(36),
    height: mm(8),
    color: skyLight,
  });
  page.drawText("#", { x: mm(21), y: y + mm(0.5), size: 9, font: fontBold, color: skyDark });
  page.drawText("Item / Description", {
    x: mm(30),
    y: y + mm(0.5),
    size: 9,
    font: fontBold,
    color: skyDark,
  });

  const drawRight = (
    p: typeof page,
    text: string,
    rightX: number,
    yPos: number,
    size: number,
    font: typeof fontRegular,
    color: typeof darkSlate
  ) => {
    const safe = sanitizeWinAnsi(text);
    const w = font.widthOfTextAtSize(safe, size);
    p.drawText(safe, { x: rightX - w, y: yPos, size, font, color });
  };

  drawRight(page, "Qty", width - mm(62), y + mm(0.5), 9, fontBold, skyDark);
  drawRight(page, "Unit Price", width - mm(40), y + mm(0.5), 9, fontBold, skyDark);
  drawRight(page, "Total", width - mm(21), y + mm(0.5), 9, fontBold, skyDark);

  y -= mm(9);
  let grandTotal = 0;
  let hasUnpriced = false;

  for (let i = 0; i < payload.items.length; i++) {
    const item = payload.items[i];
    if (y < mm(35)) {
      page = pdfDoc.addPage([width, height]);
      y = height - mm(25);
    }

    const safeBrand = sanitizeWinAnsi(item.brand);
    const safeName = sanitizeWinAnsi(item.name) || "Item";
    const label = `${safeBrand ? `${safeBrand} - ` : ""}${safeName}`.slice(0, 58);
    page.drawText(String(i + 1), { x: mm(21), y, size: 9.5, font: fontRegular, color: darkSlate });
    page.drawText(label, { x: mm(30), y, size: 9.5, font: fontRegular, color: darkSlate });
    drawRight(page, String(item.qty), width - mm(62), y, 9.5, fontRegular, darkSlate);

    if (item.price !== null && item.price !== undefined && Number.isFinite(item.price) && item.price > 0) {
      const lineTotal = Math.round(item.price * item.qty * 100) / 100;
      grandTotal += lineTotal;
      drawRight(page, `Rs. ${formatInr(item.price)}`, width - mm(40), y, 9.5, fontRegular, darkSlate);
      drawRight(page, `Rs. ${formatInr(lineTotal)}`, width - mm(21), y, 9.5, fontRegular, darkSlate);
    } else {
      hasUnpriced = true;
      drawRight(page, "On Request", width - mm(40), y, 9.5, fontRegular, darkSlate);
      drawRight(page, "Quote", width - mm(21), y, 9.5, fontRegular, darkSlate);
    }

    page.drawLine({
      start: { x: mm(18), y: y - mm(3) },
      end: { x: width - mm(18), y: y - mm(3) },
      thickness: 0.5,
      color: borderGray,
    });
    y -= mm(8);
  }

  // Total Box
  y -= mm(4);
  const totalLabel =
    `Estimated Total: Rs. ${formatInr(grandTotal)}` +
    (hasUnpriced ? " (+ unpriced items)" : "");
  drawRight(page, totalLabel, width - mm(21), y, 11, fontBold, darkSlate);

  if (grandTotal >= 3000) {
    y -= mm(6);
    drawRight(
      page,
      `0% Bajaj Finserv EMI: Rs. ${formatInr(grandTotal / 6)}/mo for 6 months (approx.)`,
      width - mm(21),
      y,
      9,
      fontRegular,
      accentBlue
    );
  }

  const safeNotes = sanitizeWinAnsi(payload.notes);
  if (safeNotes) {
    y -= mm(10);
    page.drawText(`Notes: ${safeNotes.slice(0, 100)}`, {
      x: mm(18),
      y,
      size: 9,
      font: fontRegular,
      color: slate600,
    });
  }

  page.drawText(
    "Prices & stock subject to confirmation at store. 100% Genuine GST Billing & Brand Warranty.",
    {
      x: mm(18),
      y: mm(16),
      size: 8,
      font: fontOblique,
      color: slate500,
    }
  );

  return await pdfDoc.save();
}
