import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parsePythonLogs } from '../src/parser';
import { computeHideFoldingRanges, isSafeAnchorLine, stripTrailingComment } from '../src/hide';

describe('Hide Mode Behavior & Safe Folding', () => {
  it('should strip trailing comments without breaking # inside strings', () => {
    assert.equal(stripTrailingComment('x = 1  # comment'), 'x = 1  ');
    assert.equal(stripTrailingComment('url = "http://a#b"  # tail'), 'url = "http://a#b"  ');
    assert.equal(stripTrailingComment("tag = '#keep'"), "tag = '#keep'");
    assert.equal(stripTrailingComment('if cond:  # block'), 'if cond:  ');
  });

  it('should classify safe vs unsafe anchor lines accurately', () => {
    assert.equal(isSafeAnchorLine('x = 1'), true);
    assert.equal(isSafeAnchorLine('    # normal comment'), true);
    assert.equal(isSafeAnchorLine('    # note: colon in comment is ok'), true);
    assert.equal(isSafeAnchorLine('url = "http://a#b"'), true);

    assert.equal(isSafeAnchorLine(''), false);
    assert.equal(isSafeAnchorLine('    '), false);
    assert.equal(isSafeAnchorLine('def foo():'), false);
    assert.equal(isSafeAnchorLine('    if cond:  # comment'), false);
    assert.equal(isSafeAnchorLine('    items = ['), false);
    assert.equal(isSafeAnchorLine('    total = a + \\'), false);
    assert.equal(isSafeAnchorLine('# region setup'), false);
    assert.equal(isSafeAnchorLine('# endregion'), false);
  });

  it('should merge adjacent standalone logs and anchor to the previous safe line', () => {
    const code = [
      'def run():',
      '    step = 1',
      '    logger.info("a")',
      '    logger.debug("b")',
      '    return step'
    ].join('\n');

    const items = parsePythonLogs(code);
    const spans = computeHideFoldingRanges(code, items);

    assert.equal(spans.length, 1);
    assert.deepEqual(spans[0], {
      startLine: 1,
      endLine: 3,
      kind: 'hide-anchored'
    });
  });

  it('should skip anchoring onto block headers ending with ":" and fall back safely', () => {
    const code = [
      'if amount <= 0:',
      '    self.logger.warning("invalid")',
      '    raise ValueError("bad")',
      'if not user:',
      '    self.logger.error(',
      '        "missing",',
      '        user_id',
      '    )',
      '    return False'
    ].join('\n');

    const items = parsePythonLogs(code);
    const spans = computeHideFoldingRanges(code, items);

    // Line 1 (single-line under `if:`) cannot anchor -> omitted (relies on display:none).
    // Lines 4..7 (multiline under `if:`) cannot anchor -> falls back to self-folding (4..7).
    assert.equal(spans.length, 1);
    assert.deepEqual(spans[0], {
      startLine: 4,
      endLine: 7,
      kind: 'multiline-self'
    });
  });

  it('should handle first-line and after-blank-line logs without unsafe anchors', () => {
    const code = [
      'logger.info("first line")',
      '',
      'logger.info("after blank")',
      'logger.info(',
      '    "multiline after blank",',
      '    1',
      ')'
    ].join('\n');

    const items = parsePythonLogs(code);
    const spans = computeHideFoldingRanges(code, items);

    // Line 0 has no previous line; line 2 follows a blank line -> block [2..6] falls back to self-fold.
    assert.equal(spans.length, 1);
    assert.deepEqual(spans[0], {
      startLine: 2,
      endLine: 6,
      kind: 'multiline-self'
    });
  });

  it('should exclude inline logs and logs with trailing comments from folding', () => {
    const code = [
      'x = 1',
      'if debug: logger.info("inline")',
      'logger.info("keep comment")  # TODO: keep me',
      'logger.info("a"); logger.debug("b")',
      'logger.info(',
      '    "multiline with tail comment"',
      ')  # noqa',
      'y = 2'
    ].join('\n');

    const items = parsePythonLogs(code);
    const spans = computeHideFoldingRanges(code, items);

    // Only line 3 (`logger.info("a"); logger.debug("b")`) is standalone, anchored to line 2.
    assert.equal(spans.length, 1);
    assert.deepEqual(spans[0], {
      startLine: 2,
      endLine: 3,
      kind: 'hide-anchored'
    });
  });

  it('should never emit overlapping or invalid ranges on sample.py', () => {
    const samplePath = path.resolve(__dirname, '../samples/sample.py');
    const sampleCode = fs.readFileSync(samplePath, 'utf8');
    const items = parsePythonLogs(sampleCode);
    const spans = computeHideFoldingRanges(sampleCode, items);

    assert.ok(spans.length > 0);

    for (let i = 0; i < spans.length; i++) {
      assert.ok(spans[i].startLine >= 0);
      assert.ok(spans[i].endLine > spans[i].startLine);
      if (i > 0) {
        assert.ok(spans[i].startLine > spans[i - 1].endLine);
      }
    }
  });
});
