const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");
const XLSX = require("xlsx-js-style");

const ROOT = path.resolve(__dirname, "..");
const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

let server;
let browser;
let baseUrl;

function resolveRequest(pathname) {
  if (pathname === "/") return path.join(ROOT, "index.html");
  if (pathname === "/vendor/xlsx.full.min.js") {
    return path.join(ROOT, "vendor", "xlsx.full.min.js");
  }
  if (pathname === "/vendor/xlsx.bundle.js") {
    return path.join(ROOT, "node_modules", "xlsx-js-style", "dist", "xlsx.bundle.js");
  }
  if (pathname === "/vendor/jszip.min.js") {
    return path.join(ROOT, "node_modules", "jszip", "dist", "jszip.min.js");
  }
  const resolved = path.resolve(ROOT, "." + pathname);
  return resolved.startsWith(ROOT + path.sep) ? resolved : null;
}

test.before(async () => {
  server = http.createServer((request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const file = resolveRequest(decodeURIComponent(pathname));
    if (!file) {
      response.writeHead(400);
      response.end("Bad path");
      return;
    }
    fs.readFile(file, (error, contents) => {
      if (error) {
        response.writeHead(404);
        response.end("Not found");
        return;
      }
      response.writeHead(200, {
        "content-type": TYPES[path.extname(file)] || "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(contents);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  baseUrl = "http://127.0.0.1:" + address.port;
  browser = await chromium.launch({ headless: true });
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function openPage() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const externalRequests = [];
  const pageErrors = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin !== baseUrl) externalRequests.push(request.url());
  });
  page.on("pageerror", error => pageErrors.push(error.message));
  // The app must remain usable with all non-local network access blocked.
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === baseUrl) return route.continue();
    return route.abort();
  });
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.ModelForge && window.ModelEngine));
  return { page, externalRequests, pageErrors };
}

test("browser app boots and calculates the synthetic model without API keys or external requests", async () => {
  const { page, externalRequests, pageErrors } = await openPage();
  try {
    assert.equal(await page.locator("#overviewCompany").innerText(), "Aster Industries");
    assert.match(await page.locator("#modelStatus").innerText(), /SYNTHETIC DEMO DATASET/);
    assert.notEqual((await page.locator("#dcfEV").innerText()).trim(), "—");
    assert.deepEqual(externalRequests, [], "the browser-only workflow should not make external requests");
    assert.deepEqual(pageErrors, [], "the application should not throw browser runtime errors");
  } finally {
    await page.close();
  }
});

test("forecast, DCF and sensitivity tabs work in Chromium", async () => {
  const { page, pageErrors } = await openPage();
  try {
    await page.locator('#nav [data-page="model"]').click();
    assert.ok(await page.locator("#forecastIS tbody tr").count() >= 10);
    assert.match(await page.locator("#forecastBalanceBadge").innerText(), /BALANCED/);

    await page.locator('#nav [data-page="dcf"]').click();
    assert.notEqual((await page.locator("#dcfEV").innerText()).trim(), "—");
    assert.equal(await page.locator("#dcfWarnings").isVisible(), false);

    await page.locator('#nav [data-page="sensitivity"]').click();
    assert.ok(await page.locator("#growthSensitivity table").count() === 1);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("generic operating forecast is blocked for banks and financial institutions", async () => {
  const { page, pageErrors } = await openPage();
  try {
    await page.locator('#nav [data-page="data"]').click();
    const industry = page.locator("#industry");
    await industry.fill("Banks");
    await industry.dispatchEvent("change");
    const valuation = await page.evaluate(() => window.ModelForge.getValuation());
    assert.equal(valuation.valid, false);
    assert.ok(valuation.errors.some(message => /not suitable for banks, insurers, NBFCs/.test(message)));
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("existing-company models are blocked from valuation until verified financials are loaded", async () => {
  const { page, pageErrors } = await openPage();
  try {
    await page.locator("#chooseExistingCompany").click();
    await page.locator("#universeSearch").fill("RELIANCE");
    await page.locator('[data-select-universe="RELIANCE"]').click();
    await page.locator('#nav [data-page="overview"]').click();
    const readiness = await page.locator("#modelReadiness").innerText();
    assert.match(readiness, /Model not ready for valuation/);
    assert.match(readiness, /Revenue/);
    assert.match(readiness, /Accounts payable/);
    await page.locator('#nav [data-page="dcf"]').click();
    assert.equal(await page.locator("#dcfWarnings").isVisible(), true);
    assert.equal((await page.locator("#dcfEV").innerText()).trim(), "—");
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("privacy and source-trace disclosures are visible in the data workspace", async () => {
  const { page, pageErrors } = await openPage();
  try {
    await page.locator('#nav [data-page="data"]').click();
    const privacyText = await page.locator(".privacy-notice").innerText();
    assert.match(privacyText, /not encrypted/i);
    assert.match(privacyText, /localStorage/i);

    const traceText = await page.locator("#sourceTrace").innerText();
    assert.match(traceText, /Synthetic demo dataset/);
    assert.match(traceText, /sample-data\/aster_industries\.csv/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("company-name lookup auto-fills NSE metadata and starts a clean model", async () => {
  const { page, pageErrors } = await openPage();
  try {
    page.on("dialog", dialog => dialog.accept());
    await page.locator('#nav [data-page="data"]').click();
    assert.equal(await page.locator("#companyName").getAttribute("list"), "companySuggestions");
    await page.locator("#companyName").fill("INFY");
    assert.equal(await page.locator("#industry").inputValue(), "Information Technology", "industry should preview immediately while typing, before blur/change");
    assert.match(await page.locator("#companyLookupStatus").innerText(), /Industry auto-filled/);
    await page.locator("#companyName").dispatchEvent("change");
    await page.waitForFunction(() => window.ModelForge.getProject().security?.symbol === "INFY");
    let project = await page.evaluate(() => window.ModelForge.getProject());
    assert.equal(project.profile.name, "Infosys Ltd.");
    assert.equal(project.profile.industry, "Information Technology");
    assert.equal(project.profile.symbol, "INFY");
    assert.equal(project.profile.exchange, "NSE");
    assert.equal(await page.locator("#industry").inputValue(), "Information Technology");
    assert.match(await page.locator("#companyLookupStatus").innerText(), /Industry, ticker and exchange are auto-filled/);
    assert.equal(project.history.IS.revenue[0], null, "changing companies must not carry over the demo financials");

    await page.route("https://www.wikidata.org/w/api.php**", async route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get("action") === "wbsearchentities") {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ search: [] }) });
      } else {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ entities: {} }) });
      }
    });
    await page.locator("#companyName").fill("An Unlisted Example Private Limited");
    await page.waitForFunction(() => /No match found in the wider company directory/.test(document.querySelector("#companyLookupStatus").textContent));
    await page.locator("#companyName").dispatchEvent("change");
    await page.waitForFunction(() => window.ModelForge.getProject().profile.name === "An Unlisted Example Private Limited");
    project = await page.evaluate(() => window.ModelForge.getProject());
    assert.equal(project.profile.name, "An Unlisted Example Private Limited");
    assert.equal(project.profile.industry, "", "unknown industry must not be guessed");
    assert.match(await page.locator("#companyLookupStatus").innerText(), /Industry is left blank rather than guessed/);

    await page.locator("#companyName").fill("HDFC");
    await page.locator("#companyName").dispatchEvent("change");
    assert.equal((await page.evaluate(() => window.ModelForge.getProject())).profile.name, "An Unlisted Example Private Limited");
    assert.match(await page.locator("#companyLookupStatus").innerText(), /More than one NSE company matches/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("Wikidata fallback auto-fills industry and listing metadata outside the NSE 200 list", async () => {
  const { page, pageErrors } = await openPage();
  try {
    page.on("dialog", dialog => dialog.accept());
    await page.route("https://www.wikidata.org/w/api.php**", async route => {
      const params = new URL(route.request().url()).searchParams;
      let payload;
      if (params.get("action") === "wbsearchentities") {
        payload = { search: [{ id: "Q999001", label: "Nimbus Mobility", description: "Indian electric vehicle company" }] };
      } else if (params.get("ids") === "Q999001") {
        payload = { entities: { Q999001: {
          id: "Q999001",
          labels: { en: { value: "Nimbus Mobility" } },
          descriptions: { en: { value: "Indian electric vehicle company" } },
          claims: {
            P452: [{ mainsnak: { datavalue: { value: { id: "Q999002" } } } }],
            P249: [{ mainsnak: { datavalue: { value: "NIMBUS" } } }],
            P414: [{ mainsnak: { datavalue: { value: { id: "Q999003" } } } }]
          }
        } } };
      } else {
        payload = { entities: {
          Q999002: { labels: { en: { value: "Electric vehicle industry" } } },
          Q999003: { labels: { en: { value: "National Stock Exchange of India" } } }
        } };
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
    });
    await page.locator('#nav [data-page="data"]').click();
    await page.locator("#companyName").fill("Nimbus Mobility");
    await page.waitForFunction(() => document.querySelector("#industry").value === "Electric vehicle industry");
    assert.match(await page.locator("#companyLookupStatus").innerText(), /Industry auto-filled from Wikidata/);
    await page.locator("#companyName").dispatchEvent("change");
    await page.waitForFunction(() => window.ModelForge.getProject().security?.universeIndex === "Wikidata");
    const project = await page.evaluate(() => window.ModelForge.getProject());
    assert.equal(project.profile.name, "Nimbus Mobility");
    assert.equal(project.profile.industry, "Electric vehicle industry");
    assert.equal(project.profile.symbol, "NIMBUS");
    assert.equal(project.profile.exchange, "National Stock Exchange of India");
    assert.ok(project.importMeta.sourceNotes.join(" ").includes("wikidata.org/wiki/Q999001"));
    assert.equal(project.history.IS.revenue[0], null, "external profile lookup must not fabricate financial statements");
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("saved company profiles with a blank industry are hydrated from the NSE directory", async () => {
  const { page, pageErrors } = await openPage();
  try {
    const project = await page.evaluate(() => window.ModelForge.getProject());
    project.profile.name = "INFY";
    project.profile.industry = "";
    project.profile.symbol = "";
    project.profile.exchange = "";
    await page.evaluate(value => localStorage.setItem("modelforge.project.v2", JSON.stringify(value)), project);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.ModelForge));
    await page.waitForFunction(() => window.ModelForge.getProject().profile.industry === "Information Technology");
    const hydrated = await page.evaluate(() => window.ModelForge.getProject());
    assert.equal(hydrated.profile.name, "Infosys Ltd.");
    assert.equal(hydrated.profile.symbol, "INFY");
    assert.equal(hydrated.profile.exchange, "NSE");
    assert.match(hydrated.importMeta.sourceNotes.join(" "), /Verify that those records belong to this issuer/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("mobile viewport can navigate and read the financial model", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.ModelForge));
    await page.locator('#nav [data-page="dcf"]').click();
    assert.equal(await page.locator("#page-dcf").isVisible(), true);
    assert.ok(await page.locator("#dcfEV").isVisible());
    await page.locator('#nav [data-page="data"]').click();
    assert.equal(await page.locator("#importPanel").isVisible(), true);
  } finally {
    await page.close();
  }
});

test("existing-company picker loads exactly 100 or 200 NSE constituents without demo financials", async () => {
  const { page, pageErrors } = await openPage();
  try {
    await page.locator("#chooseExistingCompany").click();
    assert.equal(await page.locator("#existingCompanyPanel").isVisible(), true);
    assert.equal(await page.locator("#universeResults .universe-row").count(), 100);
    assert.match(await page.locator("#universeSummary").innerText(), /100 of 100/);

    await page.locator("#universeNifty200").click();
    assert.equal(await page.locator("#universeResults .universe-row").count(), 200);
    assert.match(await page.locator("#universeSummary").innerText(), /200 of 200/);

    await page.locator("#universeSearch").fill("RELIANCE");
    assert.equal(await page.locator("#universeResults .universe-row").count(), 1);
    await page.locator('[data-select-universe="RELIANCE"]').click();
    await page.waitForFunction(() => window.ModelForge.getProject().security?.symbol === "RELIANCE");
    const project = await page.evaluate(() => window.ModelForge.getProject());
    assert.equal(project.profile.name, "Reliance Industries Ltd.");
    assert.equal(project.profile.symbol, "RELIANCE");
    assert.equal(project.profile.sharesOutstanding, null);
    for (const key of ["riskFreeRate","equityRiskPremium","beta","costOfDebt","equityMarketValue","debtMarketValue","sharesOutstanding","perpetualGrowth","exitMultiple"]) {
      assert.equal(project.dcf[key], null, "A real-company selection must not inherit demo DCF input " + key);
    }
    assert.deepEqual(project.history.periods.length, 1);
    assert.equal(project.history.IS.revenue[0], null, "a real company must never inherit Aster demo financials");
    assert.match(project.importMeta.sourceNotes.join(" "), /No financial values.*fabricated or prefilled/);
    assert.match(await page.locator("#companyUniverseNotice").innerText(), /No financial statements or market quote are preloaded/);
    const readiness = await page.evaluate(() => window.ModelEngine.modelReadiness(window.ModelForge.getProject().history, "Annual").ready);
    assert.equal(readiness, false, "empty directory selection should remain blocked from valuation");
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("Screener upload auto-fills the company industry from the full listed-company index", async () => {
  const { page, pageErrors } = await openPage();
  try {
    await page.waitForFunction(() => window.ModelForge.getCompanyDirectoryCount() >= 4000);
    const rows = Array.from({ length: 85 }, () => []);
    const put = (row, values) => { rows[row - 1] = values; };
    put(1, ["COMPANY NAME", "3C IT SOLUTIONS & TELECOMS (INDIA) LIMITED"]);
    put(8, ["Current Price", 2488.3]);
    put(9, ["Market Capitalization", 900288.69]);
    put(15, ["PROFIT & LOSS"]);
    put(16, ["Report Date", 42825, 43190]);
    put(17, ["Sales", 117966, 123104]);
    put(18, ["Raw Material Cost", 94, 86]);
    put(21, ["Other Mfr. Exp", 2715, 2614]);
    put(22, ["Employee Cost", 61621, 66396]);
    put(23, ["Selling and admin", 16392, 16808]);
    put(24, ["Other Expenses", 4834, 4684]);
    put(25, ["Other Income", 4221, 3642]);
    put(26, ["Depreciation", 1987, 2014]);
    put(27, ["Interest", 32, 52]);
    put(28, ["Profit before tax", 34513, 34092]);
    put(29, ["Tax", 8156, 8212]);
    put(30, ["Net profit", 26289, 25826]);
    put(40, ["Quarters"]);
    put(55, ["BALANCE SHEET"]);
    put(56, ["Report Date", 42825, 43190]);
    put(57, ["Equity Share Capital", 197, 191]);
    put(58, ["Reserves", 86017, 84937]);
    put(59, ["Borrowings", 289, 247]);
    put(60, ["Other Liabilities", 15830, 19751]);
    put(61, ["Total", 102333, 105126]);
    put(62, ["Net Block", 11701, 11973]);
    put(63, ["Capital Work in Progress", 1541, 1278]);
    put(64, ["Investments", 41980, 36008]);
    put(65, ["Other Assets", 47111, 55867]);
    put(66, ["Total", 102333, 105126]);
    put(67, ["Receivables", 22617, 24943]);
    put(68, ["Inventory", 21, 26]);
    put(69, ["Cash & Bank", 4149, 7161]);
    put(70, ["No. of Equity Shares", 1970427941, 1914287591]);
    put(80, ["CASH FLOW:"]);
    put(81, ["Report Date", "42825.0", 43190]);
    put(82, ["Cash from Operating Activity", 25223, 25067]);
    put(83, ["Cash from Investing Activity", -16895, 3104]);
    put(84, ["Cash from Financing Activity", -11026, -26885]);
    put(85, ["Net Cash Flow", -2698, 1286]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Data Sheet");
    const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const chooserPromise = page.waitForEvent("filechooser");
    await page.locator("#loadCompanyData").click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: "3CIT_Screener_Data.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer });
    await page.waitForFunction(() => /Imported|Import failed/.test(document.querySelector("#importStatus").textContent));
    const importStatus = await page.locator("#importStatus").innerText();
    const profile = await page.evaluate(() => window.ModelForge.getProject().profile);
    assert.equal(profile.name, "3C IT Solutions & Telecoms (India) Limited", "Importer status: " + importStatus);
    assert.equal(profile.industry, "Technology services", "Importer status: " + importStatus + "; profile: " + JSON.stringify(profile));
    assert.equal(profile.industry, "Technology services");
    assert.equal(profile.symbol, "3CIT");
    assert.equal(profile.exchange, "BSE");
    assert.equal(await page.locator("#companyName").inputValue(), "3C IT Solutions & Telecoms (India) Limited");
    assert.equal(await page.locator("#industry").inputValue(), "Technology services");
    assert.match(await page.locator("#sourceTrace").innerText(), /India listed-company profile index/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("generic multi-sheet financial workbooks are rejected without changing the active project", async () => {
  const { page, pageErrors } = await openPage();
  try {
    const before = await page.evaluate(() => JSON.stringify(window.ModelForge.getProject()));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ["ACME INDUSTRIES · HISTORICAL FINANCIALS"],
      ["Period","Revenue","Cost of goods sold"],
      ["FY 2024",1000,-520],
      ["FY 2025",1100,-570],
    ]), "Income Statement");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ["Period","Cash","Total assets"],
      ["FY 2024",100,820],
      ["FY 2025",120,900],
    ]), "Balance Sheet");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ["Period","Cash flow from operations"],
      ["FY 2024",180],
      ["FY 2025",200],
    ]), "Cash Flow");
    const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    await page.locator("#fileInput").setInputFiles({
      name: "ACME_Annual_Statements.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer,
    });
    await page.waitForFunction(() => document.querySelector("#importStatus").textContent.includes("Import failed"));
    assert.match(await page.locator("#importStatus").innerText(), /Screener\.in|Data Sheet/i);
    const after = await page.evaluate(() => JSON.stringify(window.ModelForge.getProject()));
    assert.equal(after, before, "Rejected uploads must not replace or partially modify the active project.");
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("a workbook that imitates statement sections but lacks Screener metadata is rejected", async () => {
  const { page, pageErrors } = await openPage();
  try {
    const before = await page.evaluate(() => JSON.stringify(window.ModelForge.getProject()));
    const rows = [
      ["COMPANY NAME","Fake Industries Limited"],
      ["PROFIT & LOSS"],
      ["Report Date",45292],
      ["Sales",1000],
      ["BALANCE SHEET"],
      ["Report Date",45292],
      ["Equity Share Capital",100],
      ["Reserves",500],
      ["No. of Equity Shares",1000000],
      ["CASH FLOW:"],
      ["Report Date",45292],
      ["Cash from Operating Activity",100],
      ["Cash from Investing Activity",-40],
      ["Cash from Financing Activity",-20],
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Data Sheet");
    const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    await page.locator("#fileInput").setInputFiles({
      name: "Screener_export.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer,
    });
    await page.waitForFunction(() => document.querySelector("#importStatus").textContent.includes("Import failed"));
    assert.match(await page.locator("#importStatus").innerText(), /expected Screener\.in Data Sheet format/i);
    const after = await page.evaluate(() => JSON.stringify(window.ModelForge.getProject()));
    assert.equal(after, before, "A Screener-like filename or partial structure must not be imported.");
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("CSV financial statements are rejected because only Screener.in Excel exports are supported", async () => {
  const { page, pageErrors } = await openPage();
  try {
    const before = await page.evaluate(() => JSON.stringify(window.ModelForge.getProject()));
    await page.locator("#fileInput").setInputFiles({
      name: "quoted-statements.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("Period,Item,Value\r\n2024,Revenue,100\r\n", "utf8"),
    });
    await page.waitForFunction(() => document.querySelector("#importStatus").textContent.includes("Import failed"));
    assert.match(await page.locator("#importStatus").innerText(), /Only Screener\.in Data Sheet Excel exports/i);
    const after = await page.evaluate(() => JSON.stringify(window.ModelForge.getProject()));
    assert.equal(after, before, "Rejected CSV uploads must leave the existing project unchanged.");
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("multiple files are rejected because one Screener.in Data Sheet workbook is required", async () => {
  const { page, pageErrors } = await openPage();
  try {
    const before = await page.evaluate(() => JSON.stringify(window.ModelForge.getProject()));
    await page.locator(".upload-drop").evaluate(async element => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["not a workbook"], "first.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
      transfer.items.add(new File(["not a workbook"], "second.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
      element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    });
    await page.waitForFunction(() => document.querySelector("#importStatus").textContent.includes("Import failed"));
    assert.match(await page.locator("#importStatus").innerText(), /exactly one Screener\.in Data Sheet workbook/i);
    const after = await page.evaluate(() => JSON.stringify(window.ModelForge.getProject()));
    assert.equal(after,before,"Multiple-file rejection must leave the project unchanged.");
    assert.deepEqual(pageErrors,[]);
  } finally {
    await page.close();
  }
});

test("uploaded workbooks use the patched SheetJS reader separately from the legacy styled export library", async () => {
  const { page, pageErrors } = await openPage();
  try {
    const versions = await page.evaluate(() => ({
      reader: window.ModelForgeXLSXReader?.version,
      writerAvailable: Boolean(window.ModelForgeXLSXWriter?.utils?.book_new && window.ModelForgeXLSXWriter?.writeFile),
      readerAndWriterAreSeparate: window.ModelForgeXLSXReader !== window.ModelForgeXLSXWriter,
      legacyReadApiExposed: typeof window.XLSX?.read === "function",
    }));
    assert.equal(versions.reader, "0.20.3");
    assert.equal(versions.writerAvailable, true);
    assert.equal(versions.readerAndWriterAreSeparate, true);
    assert.equal(versions.legacyReadApiExposed, false);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});

test("malicious project backup values are normalised and cannot inject HTML attributes", async () => {
  const { page, pageErrors } = await openPage();
  try {
    const payload = await page.evaluate(() => {
      const project = JSON.parse(JSON.stringify(window.ModelForge.getProject()));
      project.history.IS.revenue[0] = '" autofocus onfocus="window.__modelForgeInjected=true';
      project.peers[0].revenue = '" autofocus onfocus="window.__modelForgeInjected=true';
      project.dcf.exitMultiple = '" autofocus onfocus="window.__modelForgeInjected=true';
      project.dcf.terminalMethod = "multiple";
      project.assumptions.revenueGrowth = '" autofocus onfocus="window.__modelForgeInjected=true';
      project.rawRecords = [null, { period: "2025", label: "Revenue", value: 100 }];
      return JSON.stringify(project);
    });
    await page.locator("#loadProjectFile").setInputFiles({
      name: "hostile-project.json",
      mimeType: "application/json",
      buffer: Buffer.from(payload, "utf8"),
    });
    await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("Project loaded."));
    const result = await page.evaluate(() => ({
      injected: window.__modelForgeInjected === true,
      historyValue: window.ModelForge.getProject().history.IS.revenue[0],
      peerValue: window.ModelForge.getProject().peers[0].revenue,
      dcfValue: window.ModelForge.getProject().dcf.exitMultiple,
      assumptionValue: window.ModelForge.getProject().assumptions.revenueGrowth,
      terminalInputValue: document.querySelector("#terminalValueInput")?.value,
      injectedElements: document.querySelectorAll("#historyEditor [onfocus], #peerTable [onfocus], #terminalInputs [onfocus], #historyEditor img, #peerTable img, #terminalInputs img").length,
    }));
    assert.equal(result.injected, false);
    assert.equal(result.historyValue, null);
    assert.equal(result.peerValue, null);
    assert.equal(result.dcfValue, 9);
    assert.equal(result.assumptionValue, 0.1);
    assert.equal(result.terminalInputValue, "9");
    assert.equal(result.injectedElements, 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});


test("keyboard skip link moves focus to the main workspace", async () => {
  const { page, pageErrors } = await openPage();
  try {
    await page.keyboard.press("Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement?.classList?.contains("skip-link")),
      true,
      "the skip link should be the first keyboard stop"
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.id === "main-content");
    assert.equal(await page.evaluate(() => location.hash), "#main-content");
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
});
