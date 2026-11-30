import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { sha256Hex } from "@crm/domain";
import type { BlobStore } from "./ports.js";

/** 로컬 볼륨에 해시 주소로 저장합니다. 같은 내용은 한 번만 씁니다. 나중에 S3 구현으로 바꿀 수 있습니다. */
export class LocalBlobStore implements BlobStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private pathFor(sha: string): string {
    return join(this.root, sha.slice(0, 2), sha.slice(2, 4), sha);
  }

  async put(bytes: Uint8Array) {
    const sha256 = sha256Hex(bytes);
    const path = this.pathFor(sha256);
    const exists = await stat(path).then(
      () => true,
      () => false,
    );
    if (!exists) {
      await mkdir(dirname(path), { recursive: true });
      // 임시 파일에 쓴 뒤 이름을 바꿔 중간에 깨진 파일이 남지 않게 합니다.
      const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
      await writeFile(tmp, bytes);
      await rename(tmp, path);
    }
    return { sha256, storageKey: `${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`, size: bytes.byteLength };
  }

  async get(storageKey: string): Promise<Uint8Array> {
    if (!/^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(storageKey)) throw new Error("잘못된 저장 키입니다.");
    return readFile(join(this.root, storageKey));
  }
}

/**
 * 상대 경로 데이터 폴더(BLOB_DIR 등)는 실행 위치가 아니라 워크스페이스 루트(pnpm-workspace.yaml)를 기준으로 풉니다.
 * 서버와 워커가 서로 다른 패키지 폴더에서 실행돼도 같은 파일 저장소를 보게 하기 위해서입니다.
 */
export function resolveDataDir(dir: string, from = process.cwd()): string {
  if (isAbsolute(dir)) return dir;
  let cur = resolve(from);
  for (;;) {
    if (existsSync(join(cur, "pnpm-workspace.yaml"))) return join(cur, dir);
    const up = dirname(cur);
    if (up === cur) return resolve(from, dir);
    cur = up;
  }
}
