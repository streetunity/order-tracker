import { NextResponse } from 'next/server';
import { API_BASE_URL } from '@/lib/api-config';

// Proxy for the customer reference map: /api/references/* -> backend /references/*
async function proxy(request, { params }, method) {
  try {
    const resolved = await params;
    const path = (resolved?.path || []).map(encodeURIComponent).join('/');
    const { searchParams } = new URL(request.url);
    const qs = searchParams.toString();
    const headers = { 'Content-Type': 'application/json' };
    const auth = request.headers.get('authorization');
    if (auth) headers.Authorization = auth;

    const init = { method, headers, cache: 'no-store' };
    if (method !== 'GET' && method !== 'DELETE') init.body = await request.text();

    const res = await fetch(`${API_BASE_URL}/references${path ? `/${path}` : ''}${qs ? `?${qs}` : ''}`, init);
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text || 'Unexpected response' }; }
    return NextResponse.json(data, { status: res.status });
  } catch (error) {
    console.error(`[API references] ${method} error:`, error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export const GET    = (req, ctx) => proxy(req, ctx, 'GET');
export const POST   = (req, ctx) => proxy(req, ctx, 'POST');
export const PUT    = (req, ctx) => proxy(req, ctx, 'PUT');
export const DELETE = (req, ctx) => proxy(req, ctx, 'DELETE');
