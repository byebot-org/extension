// Bumps manifest.json + package.json version, builds, commits, tags v<version>,
// and pushes so .github/workflows/build.yml publishes the Chrome & Firefox Release.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const allowDirty = args.includes('--dirty');
const targetArg = args.find((a) => !a.startsWith('-'));

const run = (cmd, cmdArgs, opts = {}) =>
  execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: 'pipe', ...opts });

const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const current = manifest.version;
const match = SEMVER.exec(current);
if (!match) {
  console.error(`Versión actual inválida en manifest.json: ${current}`);
  process.exit(1);
}

function resolveNextVersion(cur, arg) {
  const [, maj, min, pat] = SEMVER.exec(cur).map(Number);
  if (!arg || arg === 'patch') return `${maj}.${min}.${pat + 1}`;
  if (arg === 'minor') return `${maj}.${min + 1}.0`;
  if (arg === 'major') return `${maj + 1}.0.0`;
  const clean = arg.replace(/^v/, '');
  if (!SEMVER.test(clean)) {
    console.error(`Versión inválida "${arg}". Usa X.Y.Z, patch, minor o major.`);
    process.exit(1);
  }
  return clean;
}

const nextVersion = resolveNextVersion(current, targetArg);
const tag = `v${nextVersion}`;

if (!dryRun && !allowDirty) {
  const dirty = run('git', ['status', '--porcelain']).trim();
  if (dirty) {
    console.error('Tienes cambios sin commitear. Haz commit primero antes de lanzar una release:');
    console.error(dirty);
    process.exit(1);
  }
}

const existingTag = run('git', ['tag', '-l', tag]).trim();
if (existingTag) {
  console.error(`El tag ${tag} ya existe. Elige otra versión.`);
  process.exit(1);
}

// 1. Verify syntax of all JS/MJS files before modifying anything.
for (const dir of ['src', 'scripts']) {
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.js') || file.endsWith('.mjs')) {
      run('node', ['--check', `${dir}/${file}`]);
    }
  }
}

console.log(`Preparando release ${current} -> ${nextVersion} (${tag})${dryRun ? ' [dry-run]' : ''}...`);

if (dryRun) {
  run('node', ['scripts/build.mjs'], { stdio: 'inherit' });
  console.log(`[dry-run] Actualizaría manifest.json y package.json a ${nextVersion}`);
  console.log(`[dry-run] Crearía commit "Release ${tag}", tag "${tag}" y haría git push`);
  process.exit(0);
}

// 2. Update manifest.json & package.json and rebuild dist/
manifest.version = nextVersion;
pkg.version = nextVersion;
writeFileSync('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');

run('node', ['scripts/build.mjs'], { stdio: 'inherit' });

// 3. Commit, tag and push to trigger .github/workflows/build.yml
run('git', ['add', 'manifest.json', 'package.json'], { stdio: 'inherit' });
run('git', ['commit', '-m', `Release ${tag}`], { stdio: 'inherit' });
run('git', ['tag', '-a', tag, '-m', `Release ${tag}`], { stdio: 'inherit' });
run('git', ['push'], { stdio: 'inherit' });
run('git', ['push', 'origin', tag], { stdio: 'inherit' });

console.log(`\nListo: ${tag} publicado.`);
console.log('GitHub Actions generará los .zip de Chrome y Firefox aquí:');
console.log(`  https://github.com/byebot-org/extension/releases/tag/${tag}`);
