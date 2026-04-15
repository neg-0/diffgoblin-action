const core = require("@actions/core");
const github = require("@actions/github");
const puppeteer = require("puppeteer");
const { PNG } = require("pngjs");
const pixelmatch = require("pixelmatch");
const fs = require("fs");
const path = require("path");

async function takeScreenshot(url, viewport, waitTime) {
  const launchOptions = {
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
    ],
  };

  // Use system Chrome on GitHub Actions runners
  if (process.env.CHROME_BIN) {
    launchOptions.executablePath = process.env.CHROME_BIN;
  } else if (process.env.GITHUB_ACTIONS) {
    launchOptions.executablePath = "/usr/bin/google-chrome-stable";
  }

  const browser = await puppeteer.launch(launchOptions);

  try {
    const page = await browser.newPage();
    await page.setViewport(viewport);
    await page.goto(url, { waitUntil: "networkidle2", timeout: 30000 });
    await new Promise((r) => setTimeout(r, waitTime));
    return await page.screenshot({ fullPage: true });
  } finally {
    await browser.close();
  }
}

function computeDiff(bufferA, bufferB, threshold) {
  const imgA = PNG.sync.read(bufferA);
  const imgB = PNG.sync.read(bufferB);

  const width = Math.max(imgA.width, imgB.width);
  const height = Math.max(imgA.height, imgB.height);

  const pad = (img) => {
    if (img.width === width && img.height === height) return img.data;
    const out = Buffer.alloc(width * height * 4, 0);
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const src = (y * img.width + x) * 4;
        const dst = (y * width + x) * 4;
        out[dst] = img.data[src];
        out[dst + 1] = img.data[src + 1];
        out[dst + 2] = img.data[src + 2];
        out[dst + 3] = img.data[src + 3];
      }
    }
    return out;
  };

  const dataA = pad(imgA);
  const dataB = pad(imgB);
  const diff = new PNG({ width, height });

  const changedPixels = pixelmatch(dataA, dataB, diff.data, width, height, {
    threshold,
  });

  const totalPixels = width * height;
  const changePercent = ((changedPixels / totalPixels) * 100).toFixed(2);

  return {
    changedPixels,
    totalPixels,
    changePercent: parseFloat(changePercent),
    diffBuffer: PNG.sync.write(diff),
    width,
    height,
  };
}

function buildComment(baseUrl, headUrl, result, runUrl) {
  const status = result.changePercent > 0 ? "Visual changes detected" : "No visual changes";
  const icon = result.changePercent > 0 ? "warning" : "white_check_mark";

  let body = `## :${icon}: DiffGoblin Visual Diff\n\n`;
  body += `| | |\n|---|---|\n`;
  body += `| **Status** | ${status} |\n`;
  body += `| **Changed pixels** | ${result.changedPixels.toLocaleString()} / ${result.totalPixels.toLocaleString()} (${result.changePercent}%) |\n`;
  body += `| **Base URL** | ${baseUrl} |\n`;
  body += `| **Head URL** | ${headUrl} |\n`;
  body += `| **Resolution** | ${result.width}x${result.height} |\n`;

  if (runUrl) {
    body += `\n:package: [Download screenshots & diff image](${runUrl})\n`;
  }

  body += `\n---\n`;
  body += `<sub>Powered by [DiffGoblin](https://github.com/neg-0/diffgoblin-action) — open-source visual regression testing for PRs</sub>`;

  return body;
}

async function run() {
  try {
    const baseUrl = core.getInput("base-url", { required: true });
    const headUrl = core.getInput("head-url", { required: true });
    const token = core.getInput("github-token");
    const threshold = parseFloat(core.getInput("threshold")) || 0.1;
    const failOnChange = core.getInput("fail-on-change") === "true";
    const viewportWidth = parseInt(core.getInput("viewport-width")) || 1280;
    const viewportHeight = parseInt(core.getInput("viewport-height")) || 800;
    const waitTime = parseInt(core.getInput("wait-time")) || 1000;

    const viewport = { width: viewportWidth, height: viewportHeight };
    const outDir = path.join(process.env.GITHUB_WORKSPACE || ".", "diffgoblin-output");
    fs.mkdirSync(outDir, { recursive: true });

    // Screenshot both URLs
    core.info(`Screenshotting base URL: ${baseUrl}`);
    const baseBuffer = await takeScreenshot(baseUrl, viewport, waitTime);
    const basePath = path.join(outDir, "base.png");
    fs.writeFileSync(basePath, baseBuffer);

    core.info(`Screenshotting head URL: ${headUrl}`);
    const headBuffer = await takeScreenshot(headUrl, viewport, waitTime);
    const headPath = path.join(outDir, "head.png");
    fs.writeFileSync(headPath, headBuffer);

    // Compute diff
    core.info("Computing visual diff...");
    const result = computeDiff(baseBuffer, headBuffer, threshold);
    const diffPath = path.join(outDir, "diff.png");
    fs.writeFileSync(diffPath, result.diffBuffer);

    // Write JSON report
    const report = {
      baseUrl,
      headUrl,
      timestamp: new Date().toISOString(),
      changedPixels: result.changedPixels,
      totalPixels: result.totalPixels,
      changePercent: result.changePercent,
      viewport: { width: viewportWidth, height: viewportHeight },
      threshold,
    };
    fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));

    // Set outputs
    const changed = result.changePercent > 0;
    core.setOutput("changed", changed.toString());
    core.setOutput("change-percent", result.changePercent.toString());
    core.setOutput("changed-pixels", result.changedPixels.toString());
    core.setOutput("diff-path", diffPath);
    core.setOutput("base-screenshot-path", basePath);
    core.setOutput("head-screenshot-path", headPath);

    core.info(`Result: ${result.changedPixels} pixels changed (${result.changePercent}%)`);

    // Post PR comment if in a pull request context
    const context = github.context;
    if (context.payload.pull_request && token) {
      const octokit = github.getOctokit(token);
      const prNumber = context.payload.pull_request.number;

      const runUrl = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
      const commentBody = buildComment(baseUrl, headUrl, result, runUrl);

      // Find existing DiffGoblin comment to update
      const { data: comments } = await octokit.rest.issues.listComments({
        owner: context.repo.owner,
        repo: context.repo.repo,
        issue_number: prNumber,
      });

      const existing = comments.find(
        (c) => c.body && c.body.includes("DiffGoblin Visual Diff")
      );

      if (existing) {
        await octokit.rest.issues.updateComment({
          owner: context.repo.owner,
          repo: context.repo.repo,
          comment_id: existing.id,
          body: commentBody,
        });
        core.info(`Updated existing PR comment #${existing.id}`);
      } else {
        await octokit.rest.issues.createComment({
          owner: context.repo.owner,
          repo: context.repo.repo,
          issue_number: prNumber,
          body: commentBody,
        });
        core.info("Posted new PR comment");
      }
    }

    // Fail if configured and changes detected
    if (failOnChange && changed) {
      core.setFailed(
        `Visual changes detected: ${result.changePercent}% of pixels changed`
      );
    }
  } catch (error) {
    core.setFailed(error.message);
  }
}

run();
