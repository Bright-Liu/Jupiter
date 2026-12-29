import { describe, expect, it } from 'vitest';

import { CredentialFileStore } from '../../src/upstream/credential-files.js';

/** 内存文件表（合成假值，非真实凭据形态）。 */
function memoryFiles(entries: Record<string, string>): (path: string) => Promise<string> {
  return async (path) => {
    const name = path.split('/').pop() ?? '';
    const content = entries[name];
    if (content === undefined) {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    }
    return content;
  };
}

const SYNTHETIC = {
  client_id: 'test-client-id.apps.googleusercontent.com',
  client_secret: 'GOCSPX-synthetic-not-real',
  refresh_token: '1//0synthetic-refresh-not-real',
};

describe('CredentialFileStore（tasks 2.1）', () => {
  it('三键齐备时返回 trim 后的凭据集', async () => {
    let clock = 1000;
    const store = new CredentialFileStore('/tmp/ge-oauth-test', 30_000, {
      now: () => clock,
      readFileImpl: async (path) => await memoryFiles(SYNTHETIC)(path),
    });

    const creds = await store.read();
    expect(creds).toEqual({
      clientId: SYNTHETIC.client_id,
      clientSecret: SYNTHETIC.client_secret,
      refreshToken: SYNTHETIC.refresh_token,
    });
  });

  it('任一键缺失或空白即返回 null（未配置/被清空语义）', async () => {
    const noRefresh = await new CredentialFileStore('/d', 30_000, {
      readFileImpl: memoryFiles({ client_id: 'a', client_secret: 'b' }),
    }).read();
    expect(noRefresh).toBeNull();

    const blankSecret = await new CredentialFileStore('/d', 30_000, {
      readFileImpl: memoryFiles({ client_id: 'a', client_secret: '   ', refresh_token: 'c' }),
    }).read();
    expect(blankSecret).toBeNull();

    expect(await new CredentialFileStore('/d', 30_000, { readFileImpl: memoryFiles({}) }).read()).toBeNull();
  });

  it('TTL 内读缓存不重复读盘，TTL 过期后重读', async () => {
    let clock = 1000;
    let diskReads = 0;
    const store = new CredentialFileStore('/d', 30_000, {
      now: () => clock,
      readFileImpl: async (path) => {
        diskReads += 1;
        return await memoryFiles(SYNTHETIC)(path);
      },
    });

    await store.read();
    await store.read();
    await store.read();
    expect(diskReads).toBe(3); // 三键各读一次 = 一次磁盘扫描。

    clock += 30_001;
    await store.read();
    expect(diskReads).toBe(6);
  });

  it('bypassTtl 跳过缓存强读磁盘（锁等待后取轮换值用）', async () => {
    const entries: Record<string, string> = { ...SYNTHETIC };
    let clock = 1000;
    const store = new CredentialFileStore('/d', 30_000, {
      now: () => clock,
      readFileImpl: memoryFiles(entries),
    });

    await store.read();
    entries['refresh_token'] = '1//0rotated-synthetic';
    const fresh = await store.read({ bypassTtl: true });

    expect(fresh?.refreshToken).toBe('1//0rotated-synthetic');
  });

  it('invalidate 丢弃缓存；负结果不缓存：文件补齐后下一次 read 立即成功', async () => {
    const entries: Record<string, string> = { client_id: 'a', client_secret: 'b' };
    let clock = 1000;
    const store = new CredentialFileStore('/d', 30_000, {
      now: () => clock,
      readFileImpl: memoryFiles(entries),
    });

    expect(await store.read()).toBeNull();
    clock += 1;
    entries['refresh_token'] = 'c';
    expect(await store.read()).toEqual({ clientId: 'a', clientSecret: 'b', refreshToken: 'c' });

    store.invalidate();
    clock += 1;
    delete entries['refresh_token'];
    expect(await store.read()).toBeNull();
  });
});
