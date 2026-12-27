#!/usr/bin/env node
/* tools/docs_structure_check.js — docs/ 目录结构守门（纯 Node，零服务器）
 *
 * 守的是「文档目录不会再次退化」（docs/README.md 手册 批次 3）：
 *   DS-01  docs/README.md 的文档地图覆盖 docs/ 下全部 *.md（README 自身除外）
 *   DS-02  docs/ 无重复数字前缀（曾出现两个 41-）
 *   DS-03  编号文件名统一连字符（不含下划线，曾出现 40_runtime_triad_subtasks.md）
 *
 * 纯读文件系统；写文件/改名不在本脚本范围。已挂进 `collab.js verify`。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
let pass = 0, fail = 0;
function chk(id, desc, cond, detail) {
  if (cond) { pass++; console.log('✓ ' + id + '  ' + desc); }
  else { fail++; console.log('✗ ' + id + '  ' + desc + (detail ? '  :: ' + detail : '')); }
}

const files = fs.readdirSync(DOCS).filter((f) => f.endsWith('.md')).sort();
const numbered = files.filter((f) => /^\d/.test(f));

// DS-01：README 覆盖（用文件名做子串匹配：表格里写的是相对链接）
const readme = fs.readFileSync(path.join(DOCS, 'README.md'), 'utf8');
const missing = files.filter((f) => f !== 'README.md' && readme.indexOf(f) < 0);
chk('DS-01', `docs/README.md 覆盖全部 ${files.length - 1} 个 *.md`,
  missing.length === 0, '漏记: ' + missing.join(', '));

// DS-02：无重复数字前缀
const byPrefix = {};
for (const f of numbered) {
  const m = f.match(/^(\d+[a-z]?)/i);   // 41 与 41b 视为不同前缀（41b 为消重号的有意变体）
  const k = m ? m[1] : '';
  if (!k) continue;
  (byPrefix[k] = byPrefix[k] || []).push(f);
}
const dup = Object.keys(byPrefix).filter((k) => byPrefix[k].length > 1);
chk('DS-02', 'docs/ 无重复数字前缀',
  dup.length === 0, dup.map((k) => k + ' → ' + byPrefix[k].join(' | ')).join('; '));

// DS-03：编号文件名不含下划线
const under = numbered.filter((f) => f.indexOf('_') >= 0);
chk('DS-03', '编号文件名统一用连字符（不含下划线）', under.length === 0, under.join(', '));

console.log(`\n通过 ${pass} / 总数 ${pass + fail}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
