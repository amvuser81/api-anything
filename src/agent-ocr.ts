/**
 * Local OCR for the browser operator. On Windows it uses the built-in Windows.Media.Ocr engine
 * through PowerShell: no network, no extra package, and no image leaves the machine. A click is
 * checked by OCR of the full screenshot, a second OCR of the target's cropped pixels, and the
 * element's accessibility name. If the three do not agree, the click is not sent.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type AgentRect, type AgentVerification, type AgentViewport, decideVerification } from "./agent.js";

const execFileAsync = promisify(execFile);

export interface OcrLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrRecognizeOptions {
  viewport?: AgentViewport;
  crops?: { id: string; rect: AgentRect }[];
}

export interface OcrResult {
  engine: string;
  lines: OcrLine[];
  crops: Record<string, OcrLine[]>;
}

export interface OcrEngine {
  readonly name: string;
  available(): boolean;
  recognize(png: Buffer, opts?: OcrRecognizeOptions): Promise<OcrResult>;
}

export interface OcrStatus {
  available: boolean;
  engine: string;
  detail: string;
}

const WINDOWS_OCR_SCRIPT = `
param([Parameter(Mandatory=$true)][string]$RequestPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
[void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
[void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1') })[0]
function Await($op, $type) {
  $m = $asTaskGeneric.MakeGenericMethod($type)
  $t = $m.Invoke($null, @($op))
  $t.Wait(-1) | Out-Null
  return $t.Result
}
$req = Get-Content -Raw -Encoding UTF8 -LiteralPath $RequestPath | ConvertFrom-Json
$lang = New-Object Windows.Globalization.Language 'en-US'
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
if ($null -eq $engine) { throw 'Windows OCR engine is not available for en-US.' }
function Get-Ocr([string]$path) {
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()
  foreach ($line in $result.Lines) {
    $xs = @(); $ys = @(); $xe = @(); $ye = @()
    foreach ($w in $line.Words) {
      $r = $w.BoundingRect
      $xs += $r.X; $ys += $r.Y; $xe += ($r.X + $r.Width); $ye += ($r.Y + $r.Height)
    }
    if ($xs.Count -gt 0) {
      $x = ($xs | Measure-Object -Minimum).Minimum
      $y = ($ys | Measure-Object -Minimum).Minimum
      $x2 = ($xe | Measure-Object -Maximum).Maximum
      $y2 = ($ye | Measure-Object -Maximum).Maximum
      $lines += [pscustomobject]@{ text = $line.Text; x = [double]$x; y = [double]$y; width = [double]($x2 - $x); height = [double]($y2 - $y) }
    }
  }
  $stream.Dispose()
  return [pscustomobject]@{ width = [int]$decoder.PixelWidth; height = [int]$decoder.PixelHeight; lines = $lines }
}
$full = Get-Ocr $req.imagePath
$scale = 1.0
if ($req.viewport -and [double]$req.viewport.width -gt 0) { $scale = [double]$full.width / [double]$req.viewport.width }
$outLines = @()
foreach ($ln in $full.lines) {
  $outLines += [pscustomobject]@{ text = $ln.text; x = [double]($ln.x / $scale); y = [double]($ln.y / $scale); width = [double]($ln.width / $scale); height = [double]($ln.height / $scale) }
}
$cropsOut = @{}
$bmp = [System.Drawing.Bitmap]::FromFile($req.imagePath)
try {
  foreach ($crop in @($req.crops)) {
    if ($null -eq $crop) { continue }
    $cx = [int][Math]::Floor([double]$crop.rect.x * $scale)
    $cy = [int][Math]::Floor([double]$crop.rect.y * $scale)
    $cw = [int][Math]::Ceiling([double]$crop.rect.width * $scale)
    $ch = [int][Math]::Ceiling([double]$crop.rect.height * $scale)
    if ($cx -lt 0) { $cx = 0 }
    if ($cy -lt 0) { $cy = 0 }
    if ($cx + $cw -gt $full.width) { $cw = $full.width - $cx }
    if ($cy + $ch -gt $full.height) { $ch = $full.height - $cy }
    if ($cw -lt 2 -or $ch -lt 2) { $cropsOut[$crop.id] = @(); continue }
    $pad = [int][Math]::Ceiling(6 * $scale)
    $px = [Math]::Max(0, $cx - $pad)
    $py = [Math]::Max(0, $cy - $pad)
    $pw = [Math]::Min($full.width - $px, $cw + ($cx - $px) + $pad)
    $ph = [Math]::Min($full.height - $py, $ch + ($cy - $py) + $pad)
    $rect = New-Object System.Drawing.Rectangle $px, $py, $pw, $ph
    $cropBmp = $bmp.Clone($rect, $bmp.PixelFormat)
    $tmpCrop = Join-Path ([System.IO.Path]::GetTempPath()) ("aa-ocr-crop-" + [guid]::NewGuid().ToString('N') + ".png")
    $cropBmp.Save($tmpCrop, [System.Drawing.Imaging.ImageFormat]::Png)
    $cropBmp.Dispose()
    try { $cropRes = Get-Ocr $tmpCrop } finally { Remove-Item -LiteralPath $tmpCrop -ErrorAction SilentlyContinue }
    $capped = @()
    foreach ($ln in $cropRes.lines) {
      $capped += [pscustomobject]@{ text = $ln.text; x = [double](($px + $ln.x) / $scale); y = [double](($py + $ln.y) / $scale); width = [double]($ln.width / $scale); height = [double]($ln.height / $scale) }
    }
    $cropsOut[$crop.id] = $capped
  }
} finally { $bmp.Dispose() }
[pscustomobject]@{ engine = 'windows-ocr'; lines = $outLines; crops = $cropsOut } | ConvertTo-Json -Depth 8 -Compress
`;

function toLines(raw: unknown): OcrLine[] {
  if (!Array.isArray(raw)) return [];
  const out: OcrLine[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const text = String(r.text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const x = Number(r.x);
    const y = Number(r.y);
    const width = Number(r.width);
    const height = Number(r.height);
    if (!text || ![x, y, width, height].every(Number.isFinite)) continue;
    out.push({ text, x, y, width, height });
  }
  return out;
}

/** Windows built-in OCR through PowerShell + WinRT. */
export function createWindowsOcrEngine(): OcrEngine {
  const scriptHash = createHash("sha256").update(WINDOWS_OCR_SCRIPT).digest("hex").slice(0, 12);
  const scriptPath = join(tmpdir(), `api-anything-windows-ocr-${scriptHash}.ps1`);

  return {
    name: "windows-ocr",
    available: () => process.platform === "win32",

    async recognize(png: Buffer, opts: OcrRecognizeOptions = {}): Promise<OcrResult> {
      if (process.platform !== "win32") throw new Error("Windows OCR is only available on Windows.");
      const dir = mkdtempSync(join(tmpdir(), "aa-ocr-"));
      const imagePath = join(dir, "shot.png");
      const requestPath = join(dir, "request.json");
      try {
        writeFileSync(scriptPath, WINDOWS_OCR_SCRIPT, "utf8");
        writeFileSync(imagePath, png);
        writeFileSync(
          requestPath,
          JSON.stringify({
            imagePath,
            viewport: opts.viewport
              ? { width: Number(opts.viewport.width) || 0, height: Number(opts.viewport.height) || 0 }
              : undefined,
            crops: (opts.crops ?? []).map((c) => ({ id: c.id, rect: c.rect })),
          }),
          "utf8",
        );
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-RequestPath", requestPath],
          { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        );
        const text = String(stdout ?? "").trim();
        if (!text) throw new Error("Windows OCR returned no output.");
        const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Record<string, unknown>;
        const cropsOut: Record<string, OcrLine[]> = {};
        const rawCrops = parsed.crops;
        if (rawCrops && typeof rawCrops === "object" && !Array.isArray(rawCrops)) {
          for (const [id, lines] of Object.entries(rawCrops as Record<string, unknown>)) cropsOut[id] = toLines(lines);
        }
        return {
          engine: String(parsed.engine ?? "windows-ocr"),
          lines: toLines(parsed.lines),
          crops: cropsOut,
        };
      } finally {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // temp cleanup must not hide an OCR result
        }
      }
    },
  };
}

/** OCR that reports itself unavailable; for tests and for platforms without Windows OCR. */
export function createNoOcrEngine(): OcrEngine {
  return {
    name: "none",
    available: () => false,
    async recognize(): Promise<OcrResult> {
      throw new Error("OCR is not available.");
    },
  };
}

function intersectionArea(a: AgentRect, b: AgentRect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}

function padRect(rect: AgentRect, pad: number): AgentRect {
  return { x: rect.x - pad, y: rect.y - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 };
}

function linesInRect(lines: OcrLine[], rect: AgentRect): string {
  const box = padRect(rect, 4);
  const hits = lines.filter((line) => {
    const lineRect = { x: line.x, y: line.y, width: line.width, height: line.height };
    const overlap = intersectionArea(lineRect, box);
    if (overlap <= 0) return false;
    const lineArea = Math.max(1, line.width * line.height);
    return overlap / lineArea >= 0.18;
  });
  hits.sort((a, b) => a.y - b.y || a.x - b.x);
  return hits
    .map((l) => l.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Run both OCR passes (full page and cropped target) and compare them with the accessibility label.
 * Any OCR failure returns "unavailable" so the extension can report it instead of hiding it.
 */
export async function verifyClickWithOcr(input: {
  png: Buffer;
  viewport?: AgentViewport;
  candidate: { elementId?: string; name: string; rect: AgentRect };
  ocr?: OcrEngine;
}): Promise<AgentVerification> {
  const accessibleName = String(input.candidate.name ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const ocr = input.ocr;
  if (!ocr?.available()) {
    return {
      verdict: "unavailable",
      engine: "none",
      accessibleName,
      pageOcr: "",
      cropOcr: "",
      score: 0,
      summary: "OCR is not available here; the click uses the accessibility check only.",
    };
  }
  try {
    const res = await ocr.recognize(input.png, {
      ...(input.viewport ? { viewport: input.viewport } : {}),
      crops: [{ id: "target", rect: input.candidate.rect }],
    });
    const pageOcr = linesInRect(res.lines, input.candidate.rect);
    const cropLines = res.crops.target ?? [];
    let cropOcr = linesInRect(cropLines, input.candidate.rect);
    if (!cropOcr && cropLines.length) {
      cropOcr = cropLines
        .map((l) => l.text)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
    }
    const { verdict, score } = decideVerification(accessibleName, pageOcr, cropOcr);
    const label = accessibleName || "(no accessibility name)";
    const page = pageOcr || "—";
    const crop = cropOcr || "—";
    const verdictText =
      verdict === "match"
        ? "match"
        : verdict === "no-text"
          ? "no text seen; accessibility name accepted"
          : verdict === "mismatch"
            ? "mismatch; click blocked"
            : "unavailable";
    return {
      verdict,
      engine: res.engine,
      accessibleName,
      pageOcr,
      cropOcr,
      score: Math.round(score * 100) / 100,
      summary: `Accessibility “${label}” · OCR “${page}” · Crop OCR “${crop}” — ${verdictText}.`,
    };
  } catch (error) {
    return {
      verdict: "unavailable",
      engine: ocr.name,
      accessibleName,
      pageOcr: "",
      cropOcr: "",
      score: 0,
      summary: `OCR check failed (${String((error as Error)?.message ?? error).split("\n")[0]}); the click uses the accessibility check only.`,
    };
  }
}

/** Which OCR engine this machine can use right now. */
export function defaultOcrEngine(): OcrEngine {
  if (process.platform === "win32") return createWindowsOcrEngine();
  return createNoOcrEngine();
}

export function ocrStatus(ocr: OcrEngine = defaultOcrEngine()): OcrStatus {
  if (ocr.available()) {
    return {
      available: true,
      engine: ocr.name,
      detail: ocr.name === "windows-ocr" ? "Windows OCR ready (full page + crop)" : `${ocr.name} ready`,
    };
  }
  return {
    available: false,
    engine: ocr.name,
    detail: "OCR is not available on this machine; clicks use accessibility only.",
  };
}
