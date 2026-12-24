import { describe, expect, it } from 'vitest';

import { computeSessionDigest, SESSION_DIGEST_PATTERN } from '@jupiter/contracts';

import { AppError } from '../../src/errors.js';
import { resolveSessionKey, SchedulingInputError } from '../../src/scheduling/session-resolver.js';

/**
 * resolveSessionKey 单测（tasks.md 2.1 会话键解析）。
 *
 * 红线钉子：digest 恒为服务端 computeSessionDigest 产物（SHA-256 前 32 hex），客户端可控的
 * 原始 sessionId 与提示词原文绝不出现在任何返回值——它们只以摘要形态进入键。
 */

/** 一个稳定的提示词指纹样本（系统提示词 + 首条用户消息）。 */
const PROMPT_PARTS = ['You are a coding agent.', '帮我修一下这个构建错误'] as const;

describe('resolveSessionKey', () => {
  describe('sessionId 路径', () => {
    it('同输入同输出：digest 确定且命中 SESSION_DIGEST_PATTERN', () => {
      const first = resolveSessionKey({ callerId: 'new-api-1', sessionId: 'sess_abc123' });
      const second = resolveSessionKey({ callerId: 'new-api-1', sessionId: 'sess_abc123' });
      expect(first).toEqual(second);
      expect(first.sessionDigest).toMatch(SESSION_DIGEST_PATTERN);
      expect(first.callerId).toBe('new-api-1');
    });

    it('digest 恰为服务端 computeSessionDigest([sessionId]) 产物', () => {
      const resolved = resolveSessionKey({ callerId: 'new-api-1', sessionId: 'sess_abc123' });
      expect(resolved.sessionDigest).toBe(computeSessionDigest(['sess_abc123']));
    });

    it('sessionId 为 null 时落到 promptFingerprint 路径', () => {
      const resolved = resolveSessionKey({
        callerId: 'new-api-1',
        sessionId: null,
        promptFingerprint: PROMPT_PARTS,
      });
      expect(resolved.sessionDigest).toMatch(SESSION_DIGEST_PATTERN);
      expect(resolved.sessionDigest).toBe(computeSessionDigest([...PROMPT_PARTS]));
    });
  });

  describe('promptFingerprint 路径', () => {
    it('同输入同输出：digest 确定且命中 SESSION_DIGEST_PATTERN', () => {
      const first = resolveSessionKey({ callerId: 'new-api-1', promptFingerprint: PROMPT_PARTS });
      const second = resolveSessionKey({ callerId: 'new-api-1', promptFingerprint: PROMPT_PARTS });
      expect(first).toEqual(second);
      expect(first.sessionDigest).toMatch(SESSION_DIGEST_PATTERN);
    });

    it('digest 恰为服务端 computeSessionDigest(指纹 parts) 产物', () => {
      const resolved = resolveSessionKey({ callerId: 'new-api-1', promptFingerprint: PROMPT_PARTS });
      expect(resolved.sessionDigest).toBe(computeSessionDigest([...PROMPT_PARTS]));
    });

    it('sessionId 与 promptFingerprint 同时在场时 sessionId 优先', () => {
      const resolved = resolveSessionKey({
        callerId: 'new-api-1',
        sessionId: 'sess_abc123',
        promptFingerprint: PROMPT_PARTS,
      });
      expect(resolved.sessionDigest).toBe(computeSessionDigest(['sess_abc123']));
    });
  });

  describe('两路径皆缺抛 SchedulingInputError（→400）', () => {
    function expectInputError(fn: () => unknown): void {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught, 'expected missing session identity to throw').toBeInstanceOf(SchedulingInputError);
      const error = caught as SchedulingInputError;
      expect(error.statusCode).toBe(400);
      // 400 属 4xx：必须是平台统一错误的 invalid_request_error 形态，交给既有错误处理器映射。
      expect(error).toBeInstanceOf(AppError);
      expect(error.type).toBe('invalid_request_error');
    }

    it('sessionId 与 promptFingerprint 都缺省', () => {
      expectInputError(() => resolveSessionKey({ callerId: 'new-api-1' }));
    });

    it('sessionId 为 null 且无指纹', () => {
      expectInputError(() => resolveSessionKey({ callerId: 'new-api-1', sessionId: null }));
    });

    it('sessionId 为空串且无指纹', () => {
      expectInputError(() => resolveSessionKey({ callerId: 'new-api-1', sessionId: '' }));
    });

    it('指纹为空数组', () => {
      expectInputError(() => resolveSessionKey({ callerId: 'new-api-1', promptFingerprint: [] }));
    });

    it('指纹全为空串（无实质提示词身份）', () => {
      expectInputError(() => resolveSessionKey({ callerId: 'new-api-1', promptFingerprint: ['', ''] }));
    });
  });

  describe('原文不进键（客户端可控输入红线）', () => {
    /** 汇集 resolveSessionKey 一切可见返回面（返回对象 + JSON 序列化），断言原文不在场。 */
    function collectReturnValue(resolved: { callerId: string; sessionDigest: string }): string {
      return JSON.stringify(resolved);
    }

    it('原始 sessionId 不出现在任何返回值', () => {
      const sessionId = 'sess_super_secret_raw_session_id_12345';
      const resolved = resolveSessionKey({ callerId: 'new-api-1', sessionId });
      const visible = collectReturnValue(resolved);
      expect(visible).not.toContain(sessionId);
      expect(Object.keys(resolved).sort()).toEqual(['callerId', 'sessionDigest']);
    });

    it('提示词原文不出现在任何返回值（逐段断言）', () => {
      const resolved = resolveSessionKey({ callerId: 'new-api-1', promptFingerprint: PROMPT_PARTS });
      const visible = collectReturnValue(resolved);
      for (const part of PROMPT_PARTS) {
        expect(visible).not.toContain(part);
      }
      expect(Object.keys(resolved).sort()).toEqual(['callerId', 'sessionDigest']);
    });

    it('两路径产出不同 digest（同一 caller 下会话与指纹不互相碰撞）', () => {
      const bySession = resolveSessionKey({ callerId: 'new-api-1', sessionId: 'sess_abc123' });
      const byPrompt = resolveSessionKey({ callerId: 'new-api-1', promptFingerprint: PROMPT_PARTS });
      expect(bySession.sessionDigest).not.toBe(byPrompt.sessionDigest);
    });

    it('不同输入产出不同 digest（摘要区分度）', () => {
      const a = resolveSessionKey({ callerId: 'new-api-1', sessionId: 'sess_a' });
      const b = resolveSessionKey({ callerId: 'new-api-1', sessionId: 'sess_b' });
      expect(a.sessionDigest).not.toBe(b.sessionDigest);
    });
  });
});
