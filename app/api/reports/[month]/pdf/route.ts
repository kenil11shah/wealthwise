import React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { api } from '@/lib/auth';
import { reportData } from '@/lib/services/reports';
import { ReportDocument } from '@/lib/pdf/report-doc';

export const runtime = 'nodejs';
type C = { params: Promise<{ month: string }> };

export const GET = api<C>(async (_req, u, { params }) => {
  const { month } = await params;
  const d = await reportData(u.id, month);
  const buf = await renderToBuffer(React.createElement(ReportDocument, { d }) as any);
  return new Response(new Uint8Array(buf), {
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="wealthwise-report-${month}.pdf"` },
  });
});
