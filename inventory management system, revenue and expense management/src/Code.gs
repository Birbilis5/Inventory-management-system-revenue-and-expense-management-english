/**
 * Odoo -> Google Sheets sync (candles)
 * Script properties (Project Settings): ODOO_URL, ODOO_DB, ODOO_LOGIN, ODOO_KEY
 *   (optional: ODOO_FINISHED_CATEGORY, ODOO_RAW_FILTER)
 * Writes:
 *   - "Έτοιμα προϊόντα" (finished products, A:C) and "Πρώτες ύλες" (raw materials, A:D): only the grey columns
 *   - "Συνταγές" (recipes): drop-down (cell B3) to pick a product; shows the recipe material by material,
 *     the total and the cost per piece. The data goes in the hidden sheet "Συνταγές_δεδομένα".
 *     Both are created automatically if they do not exist.
 */
function onOpen() {
  // The version is shown in the menu name: if you see just "Odoo", old code is running
  SpreadsheetApp.getUi().createMenu('Odoo (v4)')
    .addItem('Ενημέρωση δεδομένων', 'syncOdoo')
    .addItem('Ενεργοποίηση καθημερινής ενημέρωσης', 'enableDaily')
    .addToUi();
}

function enableDaily() {
  ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'syncOdoo'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('syncOdoo').timeBased().everyDays(1).atHour(6).create();
}

function cfg_() {
  var p = PropertiesService.getScriptProperties();
  return { url: p.getProperty('ODOO_URL').replace(/\/$/, ''), db: p.getProperty('ODOO_DB'),
           login: p.getProperty('ODOO_LOGIN'), key: p.getProperty('ODOO_KEY') };
}

function rpc_(c, service, method, args) {
  var res = UrlFetchApp.fetch(c.url + '/jsonrpc', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service: service, method: method, args: args }, id: 1 })
  });
  var j = JSON.parse(res.getContentText());
  if (j.error) throw new Error((j.error.data && j.error.data.message) || j.error.message);
  return j.result;
}

function read_(c, uid, model, domain, fields) {
  return rpc_(c, 'object', 'execute_kw', [c.db, uid, c.key, model, 'search_read', [domain], { fields: fields }]);
}

/** Returns the first of the field names that exists on the model (or null). */
function pickField_(c, uid, model, names) {
  var f = rpc_(c, 'object', 'execute_kw', [c.db, uid, c.key, model, 'fields_get', [], { attributes: ['type'] }]);
  for (var i = 0; i < names.length; i++) if (f[names[i]]) return names[i];
  return null;
}

function syncOdoo() {
  var c = cfg_();
  var uid = rpc_(c, 'common', 'authenticate', [c.db, c.login, c.key, {}]);
  if (!uid) throw new Error('Αποτυχία σύνδεσης: ελέγξτε ODOO_DB, ODOO_LOGIN, ODOO_KEY');

  // the unit field is called product_uom_id or uom_id depending on the Odoo version
  var bomUom = pickField_(c, uid, 'mrp.bom', ['product_uom_id', 'uom_id']);
  var lineUom = pickField_(c, uid, 'mrp.bom.line', ['product_uom_id', 'uom_id']);
  var boms = read_(c, uid, 'mrp.bom', [], ['product_tmpl_id', 'product_id', 'product_qty', 'code'].concat(bomUom || []));
  var lines = read_(c, uid, 'mrp.bom.line', [], ['bom_id', 'product_id', 'product_qty', 'sequence'].concat(lineUom || []));
  boms.forEach(function (b) { b.product_uom_id = bomUom ? b[bomUom] : false; });
  lines.forEach(function (l) { l.product_uom_id = lineUom ? l[lineUom] : false; });
  // archived ones too, so a material still used in a recipe is not lost
  var prods = read_(c, uid, 'product.product', [['active', 'in', [true, false]]],
    ['name', 'product_tmpl_id', 'uom_id', 'standard_price', 'qty_available']);
  // unit factors (e.g. kg ↔ g), for correct cost when the recipe uses a different unit from the material
  var uomFactor = {};
  try {
    read_(c, uid, 'uom.uom', [['active', 'in', [true, false]]], ['factor'])
      .forEach(function (u) { uomFactor[u.id] = u.factor; });
  } catch (e) { /* if it cannot be read, we calculate without conversion */ }

  // Finished products = all products in the ODOO_FINISHED_CATEGORY category (or tag), WHETHER they have a recipe OR NOT.
  // If the property is not set, it takes products with a sales price > 0.
  var catName = PropertiesService.getScriptProperties().getProperty('ODOO_FINISHED_CATEGORY');
  var fields = ['name', 'qty_available', 'standard_price', 'default_code'];
  var tmpls;
  if (catName) {
    try {
      tmpls = read_(c, uid, 'product.template',
        ['|', ['categ_id.complete_name', 'ilike', catName], ['product_tag_ids.name', 'ilike', catName]], fields);
    } catch (e) {  // if product tags do not exist in this version
      tmpls = read_(c, uid, 'product.template', [['categ_id.complete_name', 'ilike', catName]], fields);
    }
  } else {
    tmpls = read_(c, uid, 'product.template', [['list_price', '>', 0]], fields);
  }

  var r = buildRecipes_(boms, lines, prods, uomFactor);

  // cost: from the recipe if there is one, otherwise the product cost
  var bomByTmpl = {};
  boms.forEach(function (b) { if (!bomByTmpl[b.product_tmpl_id[0]]) bomByTmpl[b.product_tmpl_id[0]] = b; });
  var finished = tmpls.map(function (t) {
    var b = bomByTmpl[t.id];
    var unitCost = b ? (r.cost[b.id] || 0) / (b.product_qty || 1) : t.standard_price;
    return [t.name, unitCost, t.qty_available];
  });

  // Raw materials = the products in the Odoo "Πρώτες ύλες" (raw materials) filter
  // (change it with the ODOO_RAW_FILTER property). If nothing is found, it takes the materials used in recipes.
  var rawName = PropertiesService.getScriptProperties().getProperty('ODOO_RAW_FILTER') || 'Πρώτες ύλες';
  var rawIds = rawProductIds_(c, uid, rawName);
  var mats = [];
  if (rawIds) {
    prods.filter(function (p) { return rawIds[p.id]; })
      .sort(function (a, b) { return a.name.localeCompare(b.name, 'el'); })
      .forEach(function (p) { mats.push([p.name, p.uom_id ? p.uom_id[1] : '', p.standard_price, p.qty_available]); });
  } else {
    var seen = {};
    lines.forEach(function (l) {
      var id = l.product_id[0];
      if (seen[id] || !r.pById[id]) return;
      seen[id] = true;
      var p = r.pById[id];
      mats.push([p.name, p.uom_id ? p.uom_id[1] : '', p.standard_price, p.qty_available]);
    });
  }
  if (mats.length > 100) {
    SpreadsheetApp.getActive().toast('Βρέθηκαν ' + mats.length + ' πρώτες ύλες· το φύλλο δείχνει τις πρώτες 100.', 'Odoo', 10);
  }

  var ss = SpreadsheetApp.getActive();
  var fin = sheet_(ss, 'Έτοιμα προϊόντα');
  write_(fin, finished, 3);
  // column E: Code (Odoo Reference / Internal Reference)
  fin.getRange('D4').copyTo(fin.getRange('E4'), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  fin.getRange('E4').setValue('Κωδικός (Reference)');
  fin.getRange('C5:C104').copyTo(fin.getRange('E5:E104'), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  fin.getRange('E5:E104').clearContent().setNumberFormat('@').setHorizontalAlignment('left');
  if (tmpls.length) {
    fin.getRange(5, 5, Math.min(tmpls.length, 100), 1)
      .setValues(tmpls.slice(0, 100).map(function (t) { return [t.default_code || '']; }));
  }
  if (fin.getColumnWidth(5) < 140) fin.setColumnWidth(5, 160);
  write_(sheet_(ss, 'Πρώτες ύλες'), mats, 4);
  writeRecipes_(ss, r);
  var st = findSheet_(ss, 'Ρυθμίσεις');
  if (st) st.getRange('B5').setValue(new Date());
}

/**
 * Returns { product id: true } for the products in the Odoo filter "name", or null if nothing is found.
 * 1) A saved filter (Favorites) with this name in Products.
 * 2) Otherwise a product category or tag with this name.
 */
function rawProductIds_(c, uid, name) {
  var ids = {}, found = false;
  var add = function (list) { list.forEach(function (id) { ids[id] = true; found = true; }); };
  var idsOf = function (model, domain) {
    if (model === 'product.template') {
      var t = read_(c, uid, model, domain, ['product_variant_ids']);
      return [].concat.apply([], t.map(function (x) { return x.product_variant_ids; }));
    }
    return read_(c, uid, model, domain, ['id']).map(function (x) { return x.id; });
  };

  // 1) saved filter
  try {
    var flt = read_(c, uid, 'ir.filters',
      [['name', 'ilike', name], ['model_id', 'in', ['product.product', 'product.template']]], ['domain', 'model_id']);
    if (flt.length) {
      var dom = JSON.parse(String(flt[0].domain)
        .replace(/\(/g, '[').replace(/\)/g, ']')
        .replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false').replace(/\bNone\b/g, 'null')
        .replace(/'/g, '"'));
      add(idsOf(flt[0].model_id, dom));
      if (found) return ids;
    }
  } catch (e) { /* fall back to category / tag */ }

  // 2) category or tag
  try {
    add(idsOf('product.product', ['|', ['categ_id.complete_name', 'ilike', name], ['product_tag_ids.name', 'ilike', name]]));
  } catch (e) {
    add(idsOf('product.product', [['categ_id.complete_name', 'ilike', name]]));
  }
  return found ? ids : null;
}

/** Converts a quantity from one Odoo unit to another (same logic as Odoo). */
function convUom_(qty, fromUom, toUom, uomFactor) {
  if (!fromUom || !toUom || fromUom[0] === toUom[0]) return qty;
  var f1 = uomFactor[fromUom[0]], f2 = uomFactor[toUom[0]];
  if (!f1 || !f2) return qty;
  return qty / f1 * f2;
}

/**
 * Builds the recipe data and the cost of each recipe.
 * data: one row per material [Product, Material, Quantity, Unit, Unit cost, Line cost, %]
 * list: one row per recipe [Product, Recipe for, Recipe total, Cost per piece]
 */
function buildRecipes_(boms, lines, prods, uomFactor) {
  var pById = {}; prods.forEach(function (p) { pById[p.id] = p; });
  var tmplHasBom = {}; boms.forEach(function (b) { tmplHasBom[b.product_tmpl_id[0]] = true; });

  var linesByBom = {};
  lines.forEach(function (l) { (linesByBom[l.bom_id[0]] = linesByBom[l.bom_id[0]] || []).push(l); });

  var nameOf = function (b) {
    var n = b.product_id ? b.product_id[1] : b.product_tmpl_id[1];
    return b.code ? n + ' (' + b.code + ')' : n;
  };
  var sorted = boms.slice().sort(function (a, b) { return nameOf(a).localeCompare(nameOf(b), 'el'); });

  var data = [], list = [], cost = {}, used = {};
  sorted.forEach(function (b) {
    // unique name for the list (if a product has 2 recipes)
    var key = nameOf(b), k = 2;
    while (used[key]) key = nameOf(b) + ' #' + (k++);
    used[key] = true;

    var ls = (linesByBom[b.id] || []).slice().sort(function (x, y) { return (x.sequence || 0) - (y.sequence || 0); });
    var batchQty = b.product_qty || 1;
    var batch = batchQty + ' ' + (b.product_uom_id ? b.product_uom_id[1] : 'τεμ.');

    // cost of each line, with the unit cost in the recipe's unit
    var det = ls.map(function (l) {
      var p = pById[l.product_id[0]];
      var unit = p ? p.standard_price * convUom_(1, l.product_uom_id, p.uom_id, uomFactor) : 0;
      var sub = p && p.product_tmpl_id && tmplHasBom[p.product_tmpl_id[0]];
      return { l: l, unit: unit, lc: l.product_qty * unit, sub: sub };
    });
    var total = det.reduce(function (s, d) { return s + d.lc; }, 0);
    cost[b.id] = total;

    if (!det.length) data.push([key, '— χωρίς υλικά —', '', '', '', 0, '', '']);
    det.forEach(function (d) {
      // material stock, converted to the recipe's unit (e.g. kg -> g)
      var p = pById[d.l.product_id[0]];
      var stock = p ? convUom_(p.qty_available, p.uom_id, d.l.product_uom_id, uomFactor) : '';
      data.push([key, d.l.product_id[1] + (d.sub ? ' ⚙' : ''), d.l.product_qty,
        d.l.product_uom_id ? d.l.product_uom_id[1] : '', d.unit, d.lc, total ? d.lc / total : 0, stock]);
    });
    list.push([key, batch, total, total / batchQty]);
  });
  return { data: data, list: list, cost: cost, pById: pById };
}

/**
 * "Συνταγές_δεδομένα" (hidden): A:G the material rows, I:L the recipe list.
 * "Συνταγές": cell B3 with a drop-down; the recipe is shown with formulas (updates instantly).
 */
function writeRecipes_(ss, r) {
  var DATA = 'Συνταγές_δεδομένα';
  var d = findSheet_(ss, DATA) || ss.insertSheet(DATA);
  d.clear();
  d.getRange(1, 1, 1, 8).setValues([['Προϊόν', 'Υλικό', 'Ποσότητα', 'Μονάδα', 'Κόστος μονάδας €', 'Κόστος γραμμής €', '%', 'Απόθεμα']]);
  d.getRange(1, 9, 1, 4).setValues([['Προϊόν', 'Συνταγή για', 'Σύνολο συνταγής €', 'Κόστος ανά τεμάχιο €']]);
  if (r.data.length) d.getRange(2, 1, r.data.length, 8).setValues(r.data);
  if (r.list.length) d.getRange(2, 9, r.list.length, 4).setValues(r.list);
  d.hideSheet();

  var sh = findSheet_(ss, 'Συνταγές') || ss.insertSheet('Συνταγές');
  var prev = String(sh.getRange('B3').getValue() || '');
  var prevSearch = String(sh.getRange('B4').getValue() || '');
  var prevQty = Number(sh.getRange('B5').getValue());
  if (!(prevQty > 0)) prevQty = 1;
  var names = r.list.map(function (x) { return x[0]; });
  var sel = names.indexOf(prev) >= 0 ? prev : (names[0] || '');

  sh.clear();
  sh.getRange('A1:H500').clearDataValidations();
  sh.setFrozenRows(0);
  var q = "'" + DATA + "'!";
  // In Greek (and other locales with a decimal comma) formulas need ";" instead of ","
  var S = /^(en|ja|zh|ko|he|iw|th|hi)/i.test(ss.getSpreadsheetLocale() || 'en') ? ',' : ';';

  // Search: column N of the hidden sheet keeps only the products that match B4
  d.getRange('N1').setValue('Αποτελέσματα αναζήτησης');
  d.getRange('N2').setFormula('=IFERROR(FILTER(I2:I' + S + 'I2:I<>""' + S +
    "ISNUMBER(SEARCH('Συνταγές'!$B$4" + S + 'I2:I)))' + S + '"— κανένα αποτέλεσμα —")');

  sh.getRange('A1').setValue('Συνταγές (BoM) με αναλυτικό κόστος').setFontWeight('bold').setFontSize(14);
  sh.getRange('A2').setValue('Γράψτε μέρος του ονόματος ή του κωδικού στο «Αναζήτηση» και διαλέξτε προϊόν από τη λίστα στο κίτρινο κελί. ⚙ = το υλικό έχει δική του συνταγή (μετράει με το κόστος του στο Odoo).')
    .setFontColor('#666666');
  sh.getRange('A3').setValue('Προϊόν:').setFontWeight('bold');
  sh.getRange('B3:F3').merge();
  sh.getRange('B3').setValue(sel).setBackground('#fff2cc').setFontColor('#1155cc').setFontWeight('bold')
    .setDataValidation(SpreadsheetApp.newDataValidation()
      .requireValueInRange(d.getRange('N2:N1000'), true)
      .setAllowInvalid(false).build());
  sh.getRange('A4').setValue('Αναζήτηση:').setFontWeight('bold');
  sh.getRange('B4:F4').merge();
  sh.getRange('B4').setValue(prevSearch).setBackground('#fff2cc').setFontColor('#1155cc');
  sh.getRange('G4').setFormula('=IF($B$4=""' + S + '""' + S + 'COUNTIFS(' + q + 'I2:I' + S +
    '"*"&$B$4&"*")&" αποτελέσματα")').setFontStyle('italic').setFontColor('#666666');

  var lk = function (col) { return 'VLOOKUP($B$3' + S + q + 'I:L' + S + col + S + 'FALSE)'; };

  // Production quantity (B5): everything is multiplied by it.
  // Factor (P2) = quantity ÷ the recipe quantity in Odoo (= total ÷ cost per piece)
  var B3 = "'Συνταγές'!$B$3", B5 = "'Συνταγές'!$B$5";
  d.getRange('P1').setValue('Συντελεστής ποσότητας');
  d.getRange('P2').setFormula('=IFERROR(' + B5 + '/(VLOOKUP(' + B3 + S + 'I:L' + S + '3' + S + 'FALSE)/VLOOKUP(' +
    B3 + S + 'I:L' + S + '4' + S + 'FALSE))' + S + B5 + ')');

  sh.getRange('A5:A7').setValues([['Ποσότητα παραγωγής'], ['Σύνολο κόστους €'], ['Κόστος ανά τεμάχιο €']]);
  sh.getRange('B5').setValue(prevQty).setBackground('#fff2cc').setFontColor('#1155cc').setFontWeight('bold')
    .setDataValidation(SpreadsheetApp.newDataValidation().requireNumberGreaterThan(0)
      .setHelpText('Γράψτε πόσα τεμάχια θέλετε να φτιάξετε').setAllowInvalid(false).build());
  sh.getRange('C5').setFormula('=IFERROR("τεμ. · η συνταγή στο Odoo είναι για "&' + lk(2) + S + '"")')
    .setFontColor('#666666');
  sh.getRange('B6').setFormula('=IFERROR(' + lk(4) + '*$B$5' + S + '"")');
  sh.getRange('B7').setFormula('=IFERROR(' + lk(4) + S + '"")');
  sh.getRange('A5:A7').setFontWeight('bold');
  sh.getRange('B6').setNumberFormat('0.000').setFontWeight('bold').setBackground('#fff2cc');
  sh.getRange('B7').setNumberFormat('0.000');

  sh.getRange('A9:F9').setValues([['Υλικό', 'Ποσότητα', 'Μονάδα', 'Κόστος μονάδας €', 'Κόστος γραμμής €', '% συνταγής']])
    .setFontWeight('bold').setBackground('#d9d9d9');
  var cond = q + 'A2:A=$B$3';
  var col = function (c, scale) {
    var f = 'FILTER(' + q + c + '2:' + c + S + cond + ')';
    return scale ? '=ARRAYFORMULA(IFERROR(' + f + '*' + q + '$P$2' + S + '""))' : '=IFERROR(' + f + S + '"")';
  };
  sh.getRange('A10:F10').setFormulas([[
    '=IFERROR(FILTER(' + q + 'B2:B' + S + cond + ')' + S + '"Διαλέξτε προϊόν στο B3")',
    col('C', true), col('D'), col('E'), col('F', true), col('G')]]);

  // Stock (G) and what is missing (H) for the production quantity
  sh.getRange('G9:H9').setValues([['Απόθεμα', 'Λείπουν']]).setFontWeight('bold').setBackground('#d9d9d9');
  sh.getRange('G10').setFormula('=ARRAYFORMULA(IFERROR(FILTER(' + q + 'H2:H' + S + cond + ')' + S + '""))');
  var G = 'IF(G10:G500<0' + S + '0' + S + 'G10:G500)';
  sh.getRange('H10').setFormula('=ARRAYFORMULA(IF(A10:A500=""' + S + '""' + S + 'IF(G10:G500=""' + S + '"?"' + S +
    'IFERROR(IF(B10:B500-' + G + '>0' + S + 'B10:B500-' + G + S + '0)' + S + '""))))').setFontWeight('bold');
  sh.getRange('G10:H500').setHorizontalAlignment('right');
  sh.getRange('C6').setFormula('=IF(OR($B$3=""' + S + 'A10="")' + S + '""' + S + 'IF(COUNTIF(H10:H500' + S + '">0")=0' + S +
    '"✔ Έχετε όλα τα υλικά"' + S + '"⚠ Λείπουν "&COUNTIF(H10:H500' + S + '">0")&" υλικά (δείτε στήλη Λείπουν)"))')
    .setFontWeight('bold');
  sh.getRange('C7').setFormula('=ARRAYFORMULA(IFERROR("Με το τωρινό απόθεμα φτιάχνετε έως "&ROUNDDOWN(MIN(FILTER(' + G +
    '/(B10:B500/$B$5)' + S + 'ISNUMBER(G10:G500)' + S + 'ISNUMBER(B10:B500)' + S + 'B10:B500>0)))&" τεμ."' + S + '""))')
    .setFontStyle('italic').setFontColor('#666666');
  var red = SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThan(0)
    .setBackground('#f9cccc').setFontColor('#b30000').setBold(true).setRanges([sh.getRange('H10:H500')]).build();
  var warn = SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('⚠')
    .setFontColor('#b30000').setRanges([sh.getRange('C6')]).build();
  var ok = SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('✔')
    .setFontColor('#1a7f1a').setRanges([sh.getRange('C6')]).build();
  sh.setConditionalFormatRules([red, warn, ok]);

  sh.getRange('B10:B500').setNumberFormat('0.###');
  sh.getRange('D10:D500').setNumberFormat('0.0000');
  sh.getRange('E10:E500').setNumberFormat('0.000');
  sh.getRange('F10:F500').setNumberFormat('0.0%');
  sh.setFrozenRows(9);
  sh.setColumnWidth(1, 320);
  sh.setColumnWidths(2, 5, 120);
  sh.setColumnWidths(7, 2, 110);
}

function write_(sheet, rows, cols) {
  sheet.getRange(5, 1, 100, cols).clearContent();
  if (rows.length) sheet.getRange(5, 1, Math.min(rows.length, 100), cols).setValues(rows.slice(0, 100));
}

// Finds a sheet ignoring accents, case and spaces (e.g. "Πρώτες ύλες" = "πρωτες υλες ")
function norm_(t) {
  return String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, '');
}
function findSheet_(ss, name) {
  var target = norm_(name), all = ss.getSheets();
  for (var i = 0; i < all.length; i++) if (norm_(all[i].getName()) === target) return all[i];
  return null;
}
function sheet_(ss, name) {
  var sh = findSheet_(ss, name);
  if (!sh) throw new Error('Δεν βρέθηκε το φύλλο "' + name + '". Φύλλα που υπάρχουν: ' +
    ss.getSheets().map(function (x) { return x.getName(); }).join(', '));
  return sh;
}
