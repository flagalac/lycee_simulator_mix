# -*- coding: utf-8 -*-
"""Dump xlsx (single sheet) to plain text without third-party deps."""
import zipfile, re, sys
import xml.etree.ElementTree as ET

NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
path = sys.argv[1]
out = sys.argv[2] if len(sys.argv) > 2 else None

z = zipfile.ZipFile(path)

# shared strings
shared = []
try:
    root = ET.fromstring(z.read('xl/sharedStrings.xml'))
    for si in root.findall(NS + 'si'):
        s = ''.join(t.text or '' for t in si.iter(NS + 't'))
        shared.append(s)
except KeyError:
    pass

wb = ET.fromstring(z.read('xl/workbook.xml'))
sheets = [(s.get('name'), s.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'))
          for s in wb.iter(NS + 'sheet')]
print('SHEETS:', sheets, file=sys.stderr)

lines = []
sheet = z.read('xl/worksheets/sheet1.xml')
root = ET.fromstring(sheet)
for row in root.iter(NS + 'row'):
    rn = row.get('r')
    cells = []
    for c in row.findall(NS + 'c'):
        ref = c.get('r')
        t = c.get('t')
        v = c.find(NS + 'v')
        isel = c.find(NS + 'is')
        if t == 's' and v is not None:
            val = shared[int(v.text)]
        elif t == 'inlineStr' and isel is not None:
            val = ''.join(x.text or '' for x in isel.iter(NS + 't'))
        elif v is not None:
            val = v.text or ''
        else:
            val = ''
        val = (val or '').replace('\r', '').replace('\n', '\\n')
        if val != '':
            cells.append(f'{ref}={val}')
    if cells:
        lines.append(f'R{rn}\t' + '\t'.join(cells))

text = '\n'.join(lines)
if out:
    with open(out, 'w', encoding='utf-8') as f:
        f.write(text)
    print('WROTE', out, len(lines), 'rows', file=sys.stderr)
else:
    print(text)
