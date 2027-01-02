// What the GPU stack gives the extension on this machine, in two launch modes:
//   playwright-default  Playwright's default flags, as the E2E suite launches (includes --enable-unsafe-swiftshader)
//   user-like           without --enable-unsafe-swiftshader, as a user's Chrome runs
// Per mode it writes <outdir>/gpu-<mode>.txt (chrome://gpu as text), .png (screenshot) and .json (browser version,
// command line, CDP SystemInfo.getInfo GPU block, WebGL renderer an extension page gets), and prints a markdown
// summary on stdout for $GITHUB_STEP_SUMMARY.
// Usage: node crossos/gpu-dump.mjs <outdir>     Env: EXT (default .output/chrome-mv3)
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const OUT = path.resolve(process.argv[2] || 'crossos-results/gpu');
const EXT = path.resolve(process.env.EXT || '.output/chrome-mv3');
const playwrightVersion = createRequire(import.meta.url)('@playwright/test/package.json').version;
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// chrome://gpu renders into shadow roots; walk them to get its text.
const pageText = () => {
    const walk = (n) => {
        let s = '';
        if (n.shadowRoot) s += walk(n.shadowRoot);
        for (const c of n.childNodes) {
            if (c.nodeType === 3) s += c.textContent;
            else if (c.nodeType === 1 && /^(STYLE|SCRIPT)$/.test(c.tagName)) continue;
            else if (c.nodeType === 1 || c.nodeType === 11) {
                s += walk(c);
                if (c.nodeType === 1 && /^(DIV|P|TR|LI|H\d|TABLE)$/.test(c.tagName)) s += '\n';
                if (c.nodeType === 1 && /^(SPAN|TD)$/.test(c.tagName)) s += ' ';
            }
        }
        return s;
    };
    return walk(document.body).replace(/[ \t]+\n/g, '\n').replace(/\n\s*\n+/g, '\n');
};

// Which WebGL contexts an extension page can create, and the renderer they report.
const glProbe = () => {
    const out = {};
    const make = {
        webgl2: () => document.createElement('canvas').getContext('webgl2'),
        webgl: () => document.createElement('canvas').getContext('webgl'),
    };
    for (const [k, f] of Object.entries(make)) {
        try {
            const gl = f();
            if (!gl) {
                out[k] = null;
                continue;
            }
            const d = gl.getExtension('WEBGL_debug_renderer_info');
            out[k] = gl.getParameter(d ? d.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
            gl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch (e) {
            out[k] = `error: ${e.message}`;
        }
    }
    return out;
};

async function dump(mode) {
    const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'cave-gpu-'));
    const out = { mode, os: `${os.platform()} ${os.release()} ${os.arch()}`, playwrightVersion, errors: [] };
    let ctx;
    try {
        ctx = await chromium.launchPersistentContext(udd, {
            headless: false,
            args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run'],
            ignoreDefaultArgs: mode === 'user-like' ? ['--enable-unsafe-swiftshader'] : undefined,
        });
        out.browserVersion = ctx.browser()?.version() ?? null;
        const cdp = await ctx.browser().newBrowserCDPSession();
        const info = await cdp.send('SystemInfo.getInfo');
        out.gpu = info.gpu;
        out.modelName = info.modelName;

        const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 20000 }));
        const extId = sw.url().split('/')[2];
        const page = ctx.pages()[0] ?? (await ctx.newPage());
        await page.goto(`chrome-extension://${extId}/options.html`);
        out.extensionPageWebGl = await page.evaluate(glProbe);

        await page.goto('chrome://gpu');
        await sleep(2500);
        const text = await page.evaluate(pageText);
        fs.writeFileSync(path.join(OUT, `gpu-${mode}.txt`), text);
        // CDP's Browser.getBrowserCommandLine needs --enable-automation, which Playwright does not pass.
        out.commandLine = text.match(/Command Line\s*:\s*(.*)/)?.[1]?.trim() ?? null;
        out.unsafeSwiftshaderFlag = out.commandLine?.includes('--enable-unsafe-swiftshader') ?? null;
        await page.screenshot({ path: path.join(OUT, `gpu-${mode}.png`), fullPage: true }).catch((e) => {
            out.errors.push(`screenshot: ${e.message}`);
        });
    } catch (e) {
        out.errors.push(String(e?.stack || e).slice(0, 1500));
    } finally {
        fs.writeFileSync(path.join(OUT, `gpu-${mode}.json`), JSON.stringify(out, null, 1));
        if (ctx) await Promise.race([ctx.close().catch(() => {}), sleep(10000)]);
        fs.rmSync(udd, { recursive: true, force: true, maxRetries: 3 });
    }
    return out;
}

const lines = [`### GPU: ${os.platform()} (${os.arch()})`, ''];
let failed = false;
for (const mode of ['playwright-default', 'user-like']) {
    const r = await dump(mode);
    const aux = r.gpu?.auxAttributes ?? {};
    const fs_ = r.gpu?.featureStatus ?? {};
    const dev = (r.gpu?.devices ?? []).map((d) => d.deviceString || `${d.vendorId}:${d.deviceId}`);
    lines.push(
        `**${mode}** (--enable-unsafe-swiftshader: ${{ true: 'yes', false: 'no' }[r.unsafeSwiftshaderFlag] ?? 'unknown'})`,
        `- Browser: ${r.browserVersion} (Playwright ${r.playwrightVersion})`,
        `- Backend: \`${aux.glImplementationParts ?? '?'}\`, display type \`${aux.displayType ?? '?'}\`, device: ${[...new Set(dev)].join('; ') || '?'}`,
        `- GL renderer (GPU process): ${aux.glRenderer ?? '?'}`,
        `- WebGL in an extension page: webgl2 = ${r.extensionPageWebGl?.webgl2 ?? 'none'}; webgl = ${r.extensionPageWebGl?.webgl ?? 'none'}`,
        `- Feature status: ${['webgl', '2d_canvas', 'gpu_compositing', 'rasterization', 'webgpu'].map((k) => `${k}=${fs_[k] ?? '-'}`).join(', ')}`,
    );
    if (r.errors.length) {
        failed = true;
        lines.push(`- Errors: \`${r.errors.join(' | ').replace(/\s+/g, ' ').slice(0, 600)}\``);
    }
    lines.push('');
}
lines.push(`Files: gpu-*.txt (chrome://gpu), gpu-*.json (command line, SystemInfo), gpu-*.png in the artifact.`, '');
console.log(lines.join('\n'));
if (failed) process.exitCode = 1;
