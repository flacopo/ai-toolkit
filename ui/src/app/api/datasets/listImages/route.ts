import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { promisify } from 'util';
import { getDatasetsRoot } from '@/server/settings';
import { isDatasetSortOrder } from '@/utils/datasetSort';

const brotliCompress = promisify(zlib.brotliCompress);
const gzipCompress = promisify(zlib.gzip);

export async function POST(request: Request) {
  const datasetsPath = await getDatasetsRoot();
  const body = await request.json();
  const { datasetName, sort = 'name-asc' } = body;
  if (!isDatasetSortOrder(sort)) {
    return NextResponse.json({ error: 'Invalid sort order' }, { status: 400 });
  }
  if (typeof datasetName !== 'string' || datasetName.trim() === '') {
    return NextResponse.json({ error: 'Invalid dataset name' }, { status: 400 });
  }
  const datasetFolder = path.resolve(datasetsPath, datasetName);
  // Must resolve to a direct child of the datasets root; rejects "..", absolute paths, and the root itself.
  if (path.dirname(datasetFolder) !== datasetsPath || datasetFolder === datasetsPath) {
    return NextResponse.json({ error: 'Invalid dataset name' }, { status: 400 });
  }

  try {
    // Check if folder exists
    try {
      await fs.promises.access(datasetFolder);
    } catch {
      return NextResponse.json({ error: `Folder '${datasetName}' not found` }, { status: 404 });
    }

    // Find all images recursively
    const imageFiles = await findImagesRecursively(datasetFolder);

    // Sort server-side so the client doesn't have to sort large lists
    if (sort === 'newest' || sort === 'oldest') {
      const addedTimes = new Map<string, number>();
      // Bound filesystem concurrency for large datasets. Name sorting needs no stats.
      for (let offset = 0; offset < imageFiles.length; offset += 64) {
        await Promise.all(imageFiles.slice(offset, offset + 64).map(async imagePath => {
          try {
            const stat = await fs.promises.stat(imagePath);
            // Some filesystems don't expose creation time; fall back to media mtime.
            addedTimes.set(imagePath, stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs);
          } catch (error) {
            // A file can be deleted while the directory is being listed.
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }));
      }
      const direction = sort === 'newest' ? -1 : 1;
      imageFiles.sort((a, b) =>
        direction * ((addedTimes.get(a) ?? 0) - (addedTimes.get(b) ?? 0)) || a.localeCompare(b),
      );
    } else {
      const direction = sort === 'name-desc' ? -1 : 1;
      imageFiles.sort((a, b) => direction * a.localeCompare(b));
    }

    // Send a single shared root plus each file's sub-path, rather than repeating the full
    // absolute path (and an "img_path" key) on every entry. The root carries the trailing
    // OS separator so the client rebuilds the native path with a plain concat (root + subPath),
    // keeping correct paths on Windows, macOS, and Linux without any separator logic client-side.
    const root = datasetFolder + path.sep;
    const result = imageFiles.map(imgPath => imgPath.slice(root.length));

    // Compress the payload explicitly. Even after stripping the shared prefix these lists
    // still gzip/brotli down substantially — a big win on slow connections and huge datasets.
    // The browser decompresses transparently via Content-Encoding, so the client just parses JSON.
    const json = JSON.stringify({ root, images: result });
    const acceptEncoding = request.headers.get('accept-encoding') ?? '';

    if (/\bbr\b/.test(acceptEncoding)) {
      const body = await brotliCompress(json);
      return new NextResponse(body as any, {
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'br' },
      });
    }
    if (/\bgzip\b/.test(acceptEncoding)) {
      const body = await gzipCompress(json);
      return new NextResponse(body as any, {
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      });
    }

    return new NextResponse(json, { headers: { 'Content-Type': 'application/json' } });
  } catch (error) {
    console.error('Error finding images:', error);
    return NextResponse.json({ error: 'Failed to process request' }, { status: 500 });
  }
}

/**
 * Recursively finds all image files in a directory and its subdirectories
 * @param dir Directory to search
 * @returns Array of absolute paths to image files
 */
async function findImagesRecursively(dir: string, visited: Set<string> = new Set()): Promise<string[]> {
  // realpath guard so symlink cycles can't recurse forever
  const real = await fs.promises.realpath(dir).catch(() => dir);
  if (visited.has(real)) return [];
  visited.add(real);

  const imageExtensions = ['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.avi', '.mov', '.mkv', '.wmv', '.m4v', '.flv', '.mp3', '.wav', '.flac', '.ogg'];
  let results: string[] = [];

  // withFileTypes avoids a separate stat per entry — a big win on large datasets.
  // Async readdir yields between directories so other requests aren't blocked.
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });

  const subdirs: string[] = [];
  for (const entry of entries) {
    const name = entry.name;
    if (name.startsWith('.')) continue;
    const itemPath = path.join(dir, name);

    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      // follow symlinks; broken links are skipped
      const stat = await fs.promises.stat(itemPath).catch(() => null);
      isDir = !!stat?.isDirectory();
      isFile = !!stat?.isFile();
    }

    if (isDir) {
      if (name === '_controls') continue;
      subdirs.push(itemPath);
    } else if (isFile) {
      const ext = path.extname(name).toLowerCase();
      if (imageExtensions.includes(ext)) {
        results.push(itemPath);
      }
    }
  }

  // Recurse into subdirectories concurrently.
  const nested = await Promise.all(subdirs.map(subdir => findImagesRecursively(subdir, visited)));
  for (const list of nested) {
    results = results.concat(list);
  }

  return results;
}
