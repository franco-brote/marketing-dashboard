import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { fetchWindsorAccounts } from '@/lib/windsor'
import { getCampaignOverrides } from '@/lib/storage'
import type { AccountData, CampaignSpend } from '@/lib/types'

export const dynamic = 'force-dynamic'
export const maxDuration = 25

const CACHE_TTL_MS = 55 * 60 * 1000 // 55 min (safe margin under 1h)

function normName(s: string): string {
  return s.toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[|\-_]+/g, ' ')
    .replace(/\s+/g, ' ').trim()
}

function supabaseService() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
}

// ── Persistent cache: windsor_cache table ──────────────────────────────────────
// CREATE TABLE IF NOT EXISTS windsor_cache (
//   cache_key TEXT PRIMARY KEY,
//   data JSONB NOT NULL,
//   fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
// );

interface CachedWindsor {
  accounts:  AccountData[]
  campaigns: CampaignSpend[]
  adsets:    CampaignSpend[]
}

async function readCache(key: string): Promise<CachedWindsor | null> {
  try {
    const sb = supabaseService()
    const cutoff = new Date(Date.now() - CACHE_TTL_MS).toISOString()
    const { data, error } = await sb
      .from('windsor_cache')
      .select('data, fetched_at')
      .eq('cache_key', key)
      .gt('fetched_at', cutoff)
      .single()
    if (error || !data) return null
    return data.data as CachedWindsor
  } catch {
    return null
  }
}

async function writeCache(key: string, value: CachedWindsor): Promise<void> {
  try {
    const sb = supabaseService()
    await sb.from('windsor_cache').upsert(
      { cache_key: key, data: value, fetched_at: new Date().toISOString() },
      { onConflict: 'cache_key' }
    )
  } catch {
    // fail silently — cache is best-effort
  }
}

// ── Discover accounts from budgets table (zero-spend this month) ───────────────
async function discoverAccountsFromDB(
  knownMeta:   Set<string>,
  knownGoogle: Set<string>,
): Promise<{ fb: AccountData[]; gg: AccountData[] }> {
  try {
    const sb = supabaseService()
    const { data } = await sb
      .from('budgets')
      .select('account_id, client_name, source')
      .neq('account_id', '__pending__')
      .in('source', ['facebook', 'google'])
    if (!data) return { fb: [], gg: [] }

    const fbSeen = new Set<string>()
    const ggSeen = new Set<string>()
    const fb: AccountData[] = []
    const gg: AccountData[] = []

    for (const row of data) {
      if (!row.account_id) continue
      if (row.source === 'facebook' && !knownMeta.has(row.account_id) && !fbSeen.has(row.account_id)) {
        fbSeen.add(row.account_id)
        fb.push({ account_id: row.account_id, account_name: row.client_name ?? row.account_id, source: 'facebook', spend: 0, recent_spend: 0, campaign_count: 0 })
      }
      if (row.source === 'google' && !knownGoogle.has(row.account_id) && !ggSeen.has(row.account_id)) {
        ggSeen.add(row.account_id)
        gg.push({ account_id: row.account_id, account_name: row.client_name ?? row.account_id, source: 'google', spend: 0, recent_spend: 0, campaign_count: 0 })
      }
    }
    return { fb, gg }
  } catch {
    return { fb: [], gg: [] }
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const year  = parseInt(searchParams.get('year')  ?? String(new Date().getFullYear()))
  const month = parseInt(searchParams.get('month') ?? String(new Date().getMonth() + 1))
  const force = searchParams.get('force') === 'true'

  try {
    const cacheKey = `windsor_${year}_${month}`

    // Check persistent cache first (skipped on force refresh)
    if (!force) {
      const cached = await readCache(cacheKey)
      if (cached) {
        const [overrides] = await Promise.all([getCampaignOverrides()])
        const overrideMap = new Map(overrides.map(o => [`${o.account_id}|${o.source}|${o.campaign_name_norm}`, o]))
        const finalCampaigns = cached.campaigns
          .filter(c => !overrideMap.get(`${c.account_id}|${c.source}|${normName(c.campaign_name)}`)?.hidden)
          .map(c => {
            const ov = overrideMap.get(`${c.account_id}|${c.source}|${normName(c.campaign_name)}`)
            return ov?.manual_spent != null ? { ...c, spend: ov.manual_spent } : c
          })
        const finalAdsets = cached.adsets.filter(
          a => !overrideMap.get(`${a.account_id}|${a.source}|${normName(a.campaign_name)}`)?.hidden
        )
        return NextResponse.json(
          { data: cached.accounts, campaigns: finalCampaigns, adsets: finalAdsets, year, month, cached: true },
          { headers: { 'Cache-Control': 'private, max-age=300, stale-while-revalidate=600' } }
        )
      }
    }

    // Cache miss or force: fetch from Windsor + overrides in parallel
    const [{ accounts, campaigns, adsets }, overrides] = await Promise.all([
      fetchWindsorAccounts(year, month, force),
      getCampaignOverrides(),
    ])

    // Merge accounts from budgets DB (zero-spend clients active in past months)
    const knownMeta   = new Set(accounts.filter(a => a.source === 'facebook').map(a => a.account_id))
    const knownGoogle = new Set(accounts.filter(a => a.source === 'google').map(a => a.account_id))
    const { fb: extraFb, gg: extraGg } = await discoverAccountsFromDB(knownMeta, knownGoogle)
    const allAccounts = [...accounts, ...extraFb, ...extraGg]

    // Write to persistent cache (non-blocking)
    writeCache(cacheKey, { accounts: allAccounts, campaigns, adsets })

    const overrideMap = new Map(overrides.map(o => [`${o.account_id}|${o.source}|${o.campaign_name_norm}`, o]))
    const finalCampaigns = campaigns
      .filter(c => !overrideMap.get(`${c.account_id}|${c.source}|${normName(c.campaign_name)}`)?.hidden)
      .map(c => {
        const ov = overrideMap.get(`${c.account_id}|${c.source}|${normName(c.campaign_name)}`)
        return ov?.manual_spent != null ? { ...c, spend: ov.manual_spent } : c
      })
    const finalAdsets = adsets.filter(
      a => !overrideMap.get(`${a.account_id}|${a.source}|${normName(a.campaign_name)}`)?.hidden
    )

    const cc = force ? 'no-store' : 'private, max-age=300, stale-while-revalidate=600'
    return NextResponse.json(
      { data: allAccounts, campaigns: finalCampaigns, adsets: finalAdsets, year, month },
      { headers: { 'Cache-Control': cc } }
    )
  } catch (err) {
    console.error('[Windsor]', err)
    return NextResponse.json({ error: String(err) }, { status: 500 })
  }
}
