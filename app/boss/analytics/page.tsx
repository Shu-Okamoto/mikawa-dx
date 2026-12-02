'use client'

import { Fragment, useEffect, useMemo, useState, useCallback, Suspense } from 'react'
import { useAuth } from '@/lib/hooks/useAuth'
import { BossHeader, BossNav } from '../_shared'

type Granularity = 'year' | 'month' | 'day'
type ViewKey    = 'daily' | 'category' | 'dow' | 'weather' | 'souzai-loss' | 'mochi-loss'

interface Bucket {
  amount        : number
  souzai        : number
  shipmentSouzai: number
  mochi         : number
  shipmentMochi : number
  mochiOrder    : number   // 餅の予約注文ぶん
  hana          : number
  paypay        : number
  voucher       : number   // プレミアム商品券
  customerCount : number
  days          : number
}

interface DailyEntry {
  date    : string
  dow     : number
  weather : string | null
  byStore : Record<string, Bucket>
}

interface MonthlyEntry {
  month   : number
  byStore : Record<string, Bucket>
}

interface DowEntry {
  dow         : number
  label       : string
  days        : number
  totalAmount : number
  avgAmount   : number
  avgSouzai   : number
  avgMochi    : number
  avgHana     : number
  avgCustomer : number
}

interface WeatherEntry {
  weather     : string  // '晴' | '曇' | '雨' | '雪' | '未記録'
  days        : number
  totalAmount : number
  avgAmount   : number
  avgSouzai   : number
  avgMochi    : number
  avgHana     : number
  avgCustomer : number
}

interface ApiData {
  granularity : Granularity
  ref         : string
  start       : string
  end         : string
  label       : string
  // byStoreProjected: 前年比計算専用。途中経過の期間は、経過済みは実績・残りは
  // 前年の同曜日実績をそのまま使う(=残りは前年比100%と仮定)ことで、実績合計(未経過分は
  // まだ0)対 前年フル期間、という不当に低い前年比にならないよう補正した合計。
  // 完了済み期間や日粒度では byStore と一致する。生の金額表示には使わないこと。
  total       : { byStore: Record<string, Bucket>; byStoreProjected?: Record<string, Bucket> }
  prevTotal   : { byStore: Record<string, Bucket> }
  daily?      : DailyEntry[]
  prevDaily?  : DailyEntry[]
  monthly?    : MonthlyEntry[]
  prevMonthly?: MonthlyEntry[]
  dow?        : { byStore: Record<string, DowEntry[]> }
  weather?    : { byStore: Record<string, WeatherEntry[]> }
  pastYears?  : PastYearEntry[]
  currentYear?: PastYearEntry
}

interface PastYearStoreEntry {
  amount       : number
  souzai       : number
  mochi        : number
  customerCount: number
  businessDays : number
}
interface PastYearEntry {
  year   : number
  label  : string
  byStore: Record<string, PastYearStoreEntry>
  total  : PastYearStoreEntry
}

const STORES = ['西店', '南店']

const SEGMENTS = [
  { key: 'souzai', label: '惣菜',   color: '#639922' },
  { key: 'mochi' , label: '餅'  ,   color: '#1A5276' },
  { key: 'hana'  , label: '花'  ,   color: '#E67E22' },
  { key: 'other' , label: 'その他', color: '#A8A69E' },
] as const

const VIEWS: { key: ViewKey; label: string; emoji: string }[] = [
  { key: 'daily'      , label: '日別'      , emoji: '💰' },
  { key: 'category'   , label: 'カテゴリ別', emoji: '📋' },
  { key: 'dow'        , label: '曜日別'    , emoji: '📊' },
  { key: 'weather'    , label: '天気別'    , emoji: '☀️' },
  { key: 'souzai-loss', label: '惣菜ロス'  , emoji: '🥬' },
  { key: 'mochi-loss' , label: '餅ロス'    , emoji: '🍡' },
]

const WEATHER_DISPLAY: Record<string, { emoji: string; color: string }> = {
  '晴'    : { emoji: '☀️', color: '#F1C40F' },
  '曇'    : { emoji: '☁️', color: '#95A5A6' },
  '雨'    : { emoji: '🌧️', color: '#1A5276' },
  '雪'    : { emoji: '❄️', color: '#5DADE2' },
  '未記録': { emoji: '—'  , color: '#888780' },
}

// 表示順: 月→日
const DOW_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const

function todayYmd(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
}

function shiftRef(ref: string, g: Granularity, dir: -1 | 1): string {
  const [y, m, d] = ref.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  if (g === 'year')  date.setFullYear(date.getFullYear() + dir)
  if (g === 'month') date.setMonth(date.getMonth() + dir)
  if (g === 'day')   date.setDate(date.getDate() + dir)
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`
}

// カテゴリ別テーブルの店舗内サブ列。見出しも各行もここから組み立てるので、
// 列の増減はこの配列だけで済む(列数のずれが起きない)。
// unitPrice=false は支払手段などで客単価の対象外。
// プレミアム商品券は配布期間が終わったため外している(実績入力と同じ扱い)。
// 来年また使うときは voucher の行のコメントを外す。
const CATEGORY_COLUMNS: readonly {
  key: keyof Bucket; label: string; unitPrice: boolean
}[] = [
  { key: 'souzai',     label: '惣菜',       unitPrice: true  },
  { key: 'mochi',      label: '餅',         unitPrice: true  },
  { key: 'mochiOrder', label: 'もち注文分', unitPrice: true  },
  { key: 'hana',       label: '花',         unitPrice: true  },
  { key: 'paypay',     label: 'PayPay',     unitPrice: false },
  // { key: 'voucher',    label: '商品券',     unitPrice: false },
]

function emptyBucket(): Bucket {
  return { amount: 0, souzai: 0, shipmentSouzai: 0, mochi: 0, shipmentMochi: 0,
    mochiOrder: 0, hana: 0, paypay: 0, voucher: 0, customerCount: 0, days: 0 }
}

function sumStores(byStore: Record<string, Bucket>): Bucket {
  const out = emptyBucket()
  STORES.forEach((s) => {
    const b = byStore[s]
    if (!b) return
    out.amount         += b.amount
    out.souzai         += b.souzai
    out.shipmentSouzai += b.shipmentSouzai
    out.mochi          += b.mochi
    out.shipmentMochi  += b.shipmentMochi
    out.mochiOrder     += b.mochiOrder
    out.hana           += b.hana
    out.paypay         += b.paypay
    out.voucher        += b.voucher
    out.customerCount  += b.customerCount
    out.days = Math.max(out.days, b.days)
  })
  return out
}

function yen(n: number): string {
  return '¥' + Math.round(n).toLocaleString('ja-JP')
}

function pct(curr: number, prev: number): string {
  if (prev <= 0) return '—'
  return Math.round((curr / prev) * 100) + '%'
}

function emptyDow(): DowEntry[] {
  return Array.from({ length: 7 }, (_, i) => ({
    dow: i, label: ['日','月','火','水','木','金','土'][i], days: 0,
    totalAmount: 0, avgAmount: 0, avgSouzai: 0, avgMochi: 0, avgHana: 0, avgCustomer: 0,
  }))
}

function reorderDow(entries: DowEntry[]): DowEntry[] {
  return DOW_DISPLAY_ORDER.map((i) => entries[i] ?? {
    dow: i, label: ['日','月','火','水','木','金','土'][i], days: 0,
    totalAmount: 0, avgAmount: 0, avgSouzai: 0, avgMochi: 0, avgHana: 0, avgCustomer: 0,
  })
}

function AnalyticsContent() {
  const { user, loading, error, authFetch, logout } = useAuth('all')
  const [granularity, setGranularity] = useState<Granularity>('month')
  const [ref, setRef] = useState<string>(todayYmd())
  const [view, setView] = useState<ViewKey>('daily')
  const [data, setData] = useState<ApiData | null>(null)
  const [fetching, setFetching] = useState(true)

  const fetchData = useCallback(async (g: Granularity, r: string) => {
    setFetching(true)
    try {
      const res  = await authFetch(`/api/boss/analytics/summary?granularity=${g}&ref=${r}`)
      const json = await res.json()
      if (!json.error) setData(json)
    } finally {
      setFetching(false)
    }
  }, [authFetch])

  useEffect(() => {
    if (loading || error) return
    fetchData(granularity, ref)
  }, [loading, error, fetchData, granularity, ref])

  if (loading) return <Center>読み込み中...</Center>
  if (error)   return <Center error>{error}</Center>

  // 曜日別 / 天気別は日粒度では非表示なので、自動で日別に倒す
  const effectiveView: ViewKey =
    granularity === 'day' && (view === 'dow' || view === 'weather') ? 'daily' : view

  return (
    <div style={{ fontFamily:"'BIZ UDPGothic',-apple-system,'Hiragino Sans','Yu Gothic',sans-serif",
      background:'#F5F1EA', minHeight:'100vh', paddingBottom:'24px' }}>
      <BossHeader title="📈 売上分析" subtitle={user?.name} onLogout={logout} />
      <BossNav active="/boss/analytics" />

      <div style={{ padding:'12px' }}>

        {/* 期間コントロール */}
        <div style={{ background:'white', borderRadius:'16px', padding:'16px',
          marginBottom:'12px', boxShadow:'0 2px 8px rgba(0,0,0,.04)' }}>
          <div style={{ display:'flex', gap:'6px', flexWrap:'wrap',
            marginBottom:'12px' }}>
            {([
              ['day'  , '日'],
              ['month', '月'],
              ['year' , '年'],
            ] as const).map(([key, label]) => {
              const active = granularity === key
              return (
                <button key={key} onClick={() => {
                  setGranularity(key)
                  if (key === 'day') setRef(todayYmd())
                }}
                  style={{
                    padding:'8px 16px', borderRadius:'20px', fontSize:'15px',
                    fontWeight:500, fontFamily:'inherit', cursor:'pointer',
                    border: active ? '1.5px solid #2C2C2A' : '1.5px solid #E5E1D8',
                    background: active ? '#2C2C2A' : 'white',
                    color    : active ? 'white'   : '#2C2C2A',
                  }}>{label}</button>
              )
            })}
          </div>

          <div style={{ display:'flex', alignItems:'center', gap:'8px',
            justifyContent:'center' }}>
            <button onClick={() => setRef(shiftRef(ref, granularity, -1))}
              style={navBtn}>‹</button>
            <div style={{ flex:1, textAlign:'center', fontSize:'17px',
              fontWeight:500, color:'#2C2C2A' }}>
              {data?.label ?? '—'}
            </div>
            <button onClick={() => setRef(shiftRef(ref, granularity, 1))}
              style={navBtn}>›</button>
          </div>

          <div style={{ marginTop:'12px', display:'flex',
            justifyContent:'center' }}>
            <PeriodPicker granularity={granularity} ref_={ref} onChange={setRef} />
          </div>
        </div>

        {/* ビュー切替タブ */}
        <div style={{ display:'flex', gap:'6px', marginBottom:'10px' }}>
          {VIEWS.map((v) => {
            const active   = v.key === effectiveView
            const disabled = (v.key === 'dow' || v.key === 'weather') && granularity === 'day'
            return (
              <button key={v.key} onClick={() => !disabled && setView(v.key)}
                disabled={disabled}
                style={{
                  flex:'1 1 0', padding:'10px 8px',
                  borderRadius:'12px', fontSize:'14px', fontWeight:500,
                  fontFamily:'inherit',
                  cursor: disabled ? 'not-allowed' : 'pointer',
                  opacity: disabled ? 0.4 : 1,
                  border: active ? '1.5px solid #1A5276' : '1.5px solid #E5E1D8',
                  background: active ? '#1A5276' : 'white',
                  color    : active ? 'white'   : '#2C2C2A',
                }}>{v.emoji} {v.label}</button>
            )
          })}
        </div>

        {fetching ? (
          <div style={{ background:'white', borderRadius:'16px', padding:'40px',
            textAlign:'center', color:'#888780' }}>読み込み中...</div>
        ) : !data ? (
          <div style={{ background:'white', borderRadius:'16px', padding:'40px',
            textAlign:'center', color:'#888780' }}>データがありません</div>
        ) : effectiveView === 'daily' ? (
          <>
            <DailySalesTable data={data} />
            {data.pastYears && data.pastYears.length > 0 && (
              <div style={{ marginTop:'12px' }}>
                <Past3YearsTable pastYears={data.pastYears}
                  currentYear={data.currentYear} />
              </div>
            )}
          </>
        ) : effectiveView === 'category' ? (
          <CategoryTable data={data} />
        ) : effectiveView === 'dow' ? (
          <DowChartView data={data} />
        ) : effectiveView === 'weather' ? (
          <WeatherChartView data={data} />
        ) : effectiveView === 'souzai-loss' ? (
          <LossTable data={data} kind="souzai" />
        ) : (
          <LossTable data={data} kind="mochi" />
        )}

      </div>
    </div>
  )
}

// =====================================
// 日別 (売上) ビュー: 表
// 列: 日付 | 西店(売上/客数) | 南店(売上/客数) | 本部合計(売上/客数) | 前年比
// 行: 各日 + 合計 + 平均 (粒度=月/年のみ平均行を表示)
// =====================================

function avgBucket(rows: RowData[]): Bucket {
  // データのある行 (西店または南店の amount > 0) を分母にする
  const out = emptyBucket()
  let days = 0
  rows.forEach((r) => {
    const t = sumStores(r.byStore)
    if (t.amount <= 0 && t.customerCount <= 0) return
    days++
    out.amount         += t.amount
    out.souzai         += t.souzai
    out.shipmentSouzai += t.shipmentSouzai
    out.mochi          += t.mochi
    out.shipmentMochi  += t.shipmentMochi
    out.mochiOrder     += t.mochiOrder
    out.hana           += t.hana
    out.paypay         += t.paypay
    out.voucher        += t.voucher
    out.customerCount  += t.customerCount
  })
  if (days === 0) return out
  out.amount         = Math.round(out.amount         / days)
  out.souzai         = Math.round(out.souzai         / days)
  out.shipmentSouzai = Math.round(out.shipmentSouzai / days)
  out.mochi          = Math.round(out.mochi          / days)
  out.shipmentMochi  = Math.round(out.shipmentMochi  / days)
  out.mochiOrder     = Math.round(out.mochiOrder     / days)
  out.hana           = Math.round(out.hana           / days)
  out.paypay         = Math.round(out.paypay         / days)
  out.voucher        = Math.round(out.voucher        / days)
  out.customerCount  = Math.round(out.customerCount  / days)
  out.days           = days
  return out
}

function DailySalesTable({ data }: { data: ApiData }) {
  const rows = useMemo(() => buildRows(data), [data])
  const totalRow: RowData = {
    key: 'TOTAL', label: '合計',
    byStore    : data.total.byStore,
    prevByStore: data.prevTotal.byStore,
  }
  // 平均行: 当期 / 前年同期間 をそれぞれ「データのある日」で平均
  const showAvg = data.granularity !== 'day' && rows.length > 1
  const avgByStore: Record<string, Bucket> = {}
  const avgPrevByStore: Record<string, Bucket> = {}
  if (showAvg) {
    STORES.forEach((s) => {
      avgByStore[s]     = avgBucket(rows.map((r) => ({
        ...r, byStore: { [s]: r.byStore[s]     ?? emptyBucket() },
      })))
      avgPrevByStore[s] = avgBucket(rows.map((r) => ({
        ...r, byStore: { [s]: r.prevByStore[s] ?? emptyBucket() },
      })))
    })
  }
  const avgRow: RowData = {
    key: 'AVG', label: '平均',
    byStore: avgByStore, prevByStore: avgPrevByStore,
  }

  // 印刷: 画面の「売上 一覧」表をそのまま別ウィンドウに描画して window.print()
  const handlePrint = () => {
    const w = window.open('', '_blank')
    if (!w) { alert('ポップアップがブロックされました。ブラウザの設定を確認してください。'); return }

    const money   = (n: number) => (n > 0 ? yen(n) : '—')
    const custStr = (b?: Bucket) => (b && b.customerCount > 0 ? `${b.customerCount}人` : '—')
    const yoyStr  = (cur: number, prev: number) => (prev > 0 ? pct(cur, prev) : '—')
    const colLabel = data.granularity === 'year' ? '月' : '日付'

    // 通常行 / 合計 / 平均 (売上・客数・前年比)
    // yoyOverride: 前年比セル専用の分子(途中経過の補正合計)。未指定なら tot.amount のまま。
    const dataRow = (r: RowData, cls = '', yoyOverride?: number) => {
      const wb = r.byStore['西店']
      const sb = r.byStore['南店']
      const tot  = sumStores(r.byStore)
      const ptot = sumStores(r.prevByStore)
      const sub  = r.sublabel ? ` <span class="sub">(${r.sublabel})</span>` : ''
      const wx   = r.weather ? ` ${WEATHER_DISPLAY[r.weather]?.emoji ?? ''}` : ''
      return `<tr class="${cls}">
        <td class="lbl">${r.label}${sub}${wx}</td>
        <td class="num">${money(wb?.amount ?? 0)}</td>
        <td class="num">${custStr(wb)}</td>
        <td class="num">${money(sb?.amount ?? 0)}</td>
        <td class="num">${custStr(sb)}</td>
        <td class="num tot">${money(tot.amount)}</td>
        <td class="num tot">${tot.customerCount > 0 ? tot.customerCount + '人' : '—'}</td>
        <td class="num">${yoyStr(yoyOverride ?? tot.amount, ptot.amount)}</td>
      </tr>`
    }

    const bodyRows  = rows.map((r) => dataRow(r)).join('')
    const totalHtml = dataRow(totalRow, 'total',
      sumStores(data.total.byStoreProjected ?? data.total.byStore).amount)

    // 前年比 行 + 平均 行 (粒度=月/年 のみ)
    let extraRows = ''
    if (showAvg) {
      // 前年比の分子は途中経過の補正合計(残りは前年比100%と仮定)を使う
      const yb = data.total.byStoreProjected ?? data.total.byStore
      const pb = data.prevTotal.byStore
      const wY = yb['西店'] ?? emptyBucket(); const wP = pb['西店'] ?? emptyBucket()
      const sY = yb['南店'] ?? emptyBucket(); const sP = pb['南店'] ?? emptyBucket()
      const tY = sumStores(yb); const tP = sumStores(pb)
      extraRows += `<tr class="total">
        <td class="lbl">前年比</td>
        <td class="num">${yoyStr(wY.amount, wP.amount)}</td>
        <td class="num">${yoyStr(wY.customerCount, wP.customerCount)}</td>
        <td class="num">${yoyStr(sY.amount, sP.amount)}</td>
        <td class="num">${yoyStr(sY.customerCount, sP.customerCount)}</td>
        <td class="num tot">${yoyStr(tY.amount, tP.amount)}</td>
        <td class="num tot">${yoyStr(tY.customerCount, tP.customerCount)}</td>
        <td class="num">—</td>
      </tr>`
      extraRows += dataRow(avgRow, 'total')
    }

    // 客単価 行 (売上合計 / 客数合計)。表示額は実績、前年比の分子だけ補正合計を使う。
    const tb     = data.total.byStore
    const tbProj = data.total.byStoreProjected ?? data.total.byStore
    const tpb    = data.prevTotal.byStore
    const upStr = (b?: Bucket) => { const v = unitPrice(b ?? emptyBucket()); return v > 0 ? yen(Math.round(v)) : '—' }
    const upYoy = (b?: Bucket, p?: Bucket) => {
      const cur = unitPrice(b ?? emptyBucket()); const prev = unitPrice(p ?? emptyBucket())
      return prev > 0 ? pct(cur, prev) : '—'
    }
    const totUp      = unitPrice(sumStores(tb))
    const totUpProj  = unitPrice(sumStores(tbProj))
    const totUpPrev  = unitPrice(sumStores(tpb))
    const upRow = `<tr class="up">
      <td class="lbl">客単価</td>
      <td class="num">${upStr(tb['西店'])}</td>
      <td class="num">${upYoy(tbProj['西店'], tpb['西店'])}</td>
      <td class="num">${upStr(tb['南店'])}</td>
      <td class="num">${upYoy(tbProj['南店'], tpb['南店'])}</td>
      <td class="num tot">${totUp > 0 ? yen(Math.round(totUp)) : '—'}</td>
      <td class="num tot">${totUpPrev > 0 ? pct(totUpProj, totUpPrev) : '—'}</td>
      <td class="num">—</td>
    </tr>`

    // 過去3年売上表 (画面と同じく pastYears があるときだけ付ける)
    let pastHtml = ''
    if (data.pastYears && data.pastYears.length > 0) {
      const avg = avgPastYears(data.pastYears)
      const pyCell = (e?: PastYearStoreEntry) => {
        if (!e || (e.amount === 0 && e.customerCount === 0 && e.businessDays === 0)) {
          return { amt: '—', cust: '—', up: '—', days: '—' }
        }
        const up = e.customerCount > 0 ? Math.round(e.amount / e.customerCount) : 0
        return {
          amt : yen(e.amount),
          cust: `${e.customerCount.toLocaleString()}人`,
          up  : up > 0 ? yen(up) : '—',
          days: `${e.businessDays}日`,
        }
      }
      const pyRow = (label: string, ew?: PastYearStoreEntry, es?: PastYearStoreEntry,
        et?: PastYearStoreEntry, cls = '') => {
        const cw = pyCell(ew); const cs = pyCell(es); const ct = pyCell(et)
        return `<tr class="${cls}">
          <td class="lbl">${label}</td>
          <td class="num">${cw.amt}</td><td class="num">${cw.cust}</td><td class="num">${cw.up}</td><td class="num">${cw.days}</td>
          <td class="num">${cs.amt}</td><td class="num">${cs.cust}</td><td class="num">${cs.up}</td><td class="num">${cs.days}</td>
          <td class="num tot">${ct.amt}</td><td class="num tot">${ct.cust}</td><td class="num tot">${ct.up}</td><td class="num tot">${ct.days}</td>
        </tr>`
      }
      const pyRows = data.pastYears
        .map((py) => pyRow(`${py.year}年`, py.byStore[STORES[0]], py.byStore[STORES[1]], py.total))
        .join('')
      const curRow = data.currentYear
        ? pyRow(`今年 (${data.currentYear.year}年)`, data.currentYear.byStore[STORES[0]],
            data.currentYear.byStore[STORES[1]], data.currentYear.total, 'cur')
        : ''
      const avgRow2 = pyRow('過去3年平均', avg.byStore[STORES[0]], avg.byStore[STORES[1]], avg.total, 'total')
      pastHtml = `<h2 class="sec">📈 過去3年売上表</h2>
        <table>
          <thead>
            <tr>
              <th rowspan="2">年</th>
              <th colspan="4">西店</th>
              <th colspan="4">南店</th>
              <th colspan="4" class="tot">本部合計</th>
            </tr>
            <tr>
              <th>売上</th><th>客数</th><th>客単価</th><th>営業日</th>
              <th>売上</th><th>客数</th><th>客単価</th><th>営業日</th>
              <th class="tot">売上</th><th class="tot">客数</th><th class="tot">客単価</th><th class="tot">営業日</th>
            </tr>
          </thead>
          <tbody>${pyRows}${curRow}${avgRow2}</tbody>
        </table>`
    }

    w.document.write(`<!DOCTYPE html><html lang="ja"><head>
      <meta charset="UTF-8"><title>売上一覧 ${data.label}</title>
      <style>
        body{font-family:'BIZ UDPGothic',-apple-system,'Hiragino Sans','Yu Gothic',sans-serif;padding:20px;font-size:12px;color:#2C2C2A;}
        h2{color:#1A5276;font-size:16px;margin-bottom:4px;}
        p{font-size:11px;color:#888;margin-bottom:14px;}
        table{width:100%;border-collapse:collapse;}
        th{background:#1A5276;color:white;padding:6px 8px;font-size:11px;text-align:center;border:1px solid #14496b;}
        th.tot{background:#123f5e;}
        td{padding:6px 8px;border-bottom:1px solid #E5E1D8;font-size:11px;}
        td.lbl{white-space:nowrap;}
        td.num{text-align:right;font-variant-numeric:tabular-nums;}
        td.tot{background:#FBF8F2;}
        span.sub{color:#888;font-size:10px;}
        tr.total td{font-weight:600;background:#FBF8F2;}
        tr.up td{font-weight:600;background:#F1EBDA;border-top:2px solid #E5E1D8;}
        tr.cur td{font-weight:700;background:#F5EFE0;border-top:2px solid #E5E1D8;}
        h2.sec{margin-top:22px;page-break-before:auto;}
        @media print{body{padding:10px;}tr{page-break-inside:avoid;}}
      </style>
    </head><body>
      <h2>💰 売上一覧</h2>
      <p>${data.label} · ${new Date().toLocaleDateString('ja-JP')} 印刷</p>
      <table>
        <thead>
          <tr>
            <th rowspan="2">${colLabel}</th>
            <th colspan="2">西店</th>
            <th colspan="2">南店</th>
            <th colspan="2" class="tot">本部合計</th>
            <th rowspan="2">前年比</th>
          </tr>
          <tr>
            <th>売上</th><th>客数</th>
            <th>売上</th><th>客数</th>
            <th class="tot">売上</th><th class="tot">客数</th>
          </tr>
        </thead>
        <tbody>
          ${bodyRows}
          ${totalHtml}
          ${extraRows}
          ${upRow}
        </tbody>
      </table>
      ${pastHtml}
    </body></html>`)
    w.document.close()
    setTimeout(() => w.print(), 500)
  }

  return (
    <div style={{ background:'white', borderRadius:'16px', overflow:'hidden',
      boxShadow:'0 2px 8px rgba(0,0,0,.04)' }}>
      <div style={{ padding:'12px 16px', borderBottom:'1px solid #F0ECE3',
        fontWeight:500, fontSize:'16px', display:'flex', alignItems:'center',
        justifyContent:'space-between' }}>
        <span>💰 売上 一覧</span>
        <button onClick={handlePrint}
          style={{ fontFamily:'inherit', fontSize:'13px', fontWeight:500, cursor:'pointer',
            border:'1.5px solid #1A5276', color:'#1A5276', background:'white',
            borderRadius:'10px', padding:'6px 12px' }}>🖨 印刷</button>
      </div>
      <div style={{ overflowX:'auto' }}>
        <table style={{ width:'100%', minWidth:'640px',
          borderCollapse:'collapse', fontSize:'13px' }}>
          <thead>
            <tr>
              <th rowSpan={2} style={thStyle}>
                {data.granularity === 'year' ? '月' : '日付'}
              </th>
              <th colSpan={2} style={thGroupStyle}>西店</th>
              <th colSpan={2} style={thGroupStyle}>南店</th>
              <th colSpan={2} style={thTotalGroupStyle}>本部合計</th>
              <th rowSpan={2} style={{ ...thStyle, background:'#FBF8F2', minWidth:'56px' }}>
                前年比
              </th>
            </tr>
            <tr>
              <th style={thSubStyle}>売上</th>
              <th style={thSubStyle}>客数</th>
              <th style={thSubStyle}>売上</th>
              <th style={thSubStyle}>客数</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>売上</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>客数</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <DailyRow key={r.key} row={r} />
            ))}
            <DailyRow row={totalRow} isTotal
              yoyAmt={sumStores(data.total.byStoreProjected ?? data.total.byStore).amount} />
            {showAvg && (
              <DailyYoYRow byStore={data.total.byStoreProjected ?? data.total.byStore}
                prevByStore={data.prevTotal.byStore} />
            )}
            {showAvg && <DailyRow row={avgRow} isAvg />}
            <UnitPriceRow byStore={data.total.byStore}
              prevByStore={data.prevTotal.byStore}
              projByStore={data.total.byStoreProjected} />
          </tbody>
        </table>
      </div>
    </div>
  )
}

// 客単価 = 売上合計 / 客数合計 (期間内, 重み付き)
function unitPrice(b: { amount: number; customerCount: number }): number {
  if (!b || b.customerCount <= 0) return 0
  return b.amount / b.customerCount
}

function UnitPriceRow({ byStore, prevByStore, projByStore }: {
  byStore    : Record<string, Bucket>
  prevByStore: Record<string, Bucket>
  // 前年比セル専用(途中経過の補正合計)。未指定なら byStore をそのまま使う。
  projByStore?: Record<string, Bucket>
}) {
  const total     = sumStores(byStore)
  const prevTotal = sumStores(prevByStore)
  const projTotal = projByStore ? sumStores(projByStore) : total
  const cur     = unitPrice(total)
  const projCur = unitPrice(projTotal)
  const prev    = unitPrice(prevTotal)
  const cell = (v: number) => v > 0 ? yen(Math.round(v)) : '—'
  return (
    <tr style={{ background:'#F1EBDA', borderTop:'2px solid #E5E1D8' }}>
      <td style={{ ...tdStyle, fontWeight: 600 }}>客単価</td>
      {STORES.map((s) => {
        const up     = unitPrice(byStore[s]     ?? emptyBucket())
        const projUp = unitPrice((projByStore ?? byStore)[s] ?? emptyBucket())
        const prevUp = unitPrice(prevByStore[s] ?? emptyBucket())
        return (
          <Fragment key={s}>
            <td style={{ ...tdNumStyle, fontWeight: 600 }}>{cell(up)}</td>
            <td style={{ ...tdNumStyle, color: yoyColor(projUp, prevUp) }}>
              {prevUp > 0 ? pct(projUp, prevUp) : '—'}
            </td>
          </Fragment>
        )
      })}
      <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: 600 }}>
        {cell(cur)}
      </td>
      <td style={{ ...tdNumStyle, background:'#FBF8F2', color: yoyColor(projCur, prev) }}>
        {prev > 0 ? pct(projCur, prev) : '—'}
      </td>
      <td style={{ ...tdNumStyle, color:'#888780' }}>—</td>
    </tr>
  )
}

// 店舗毎の前年比 (売上・客数) を表示する行。平均行の上に置く。
function DailyYoYRow({ byStore, prevByStore }: {
  byStore    : Record<string, Bucket>
  prevByStore: Record<string, Bucket>
}) {
  const total     = sumStores(byStore)
  const prevTotal = sumStores(prevByStore)
  const yoyCell = (cur: number, prev: number) => prev > 0
    ? <span style={{ color: yoyColor(cur, prev) }}>{pct(cur, prev)}</span>
    : <span style={{ color: '#888780' }}>—</span>
  return (
    <tr style={{ background:'#FBF8F2', borderTop:'1px solid #E5E1D8' }}>
      <td style={{ ...tdStyle, fontWeight: 600 }}>前年比</td>
      {STORES.map((s) => {
        const b  = byStore[s]     ?? emptyBucket()
        const pb = prevByStore[s] ?? emptyBucket()
        return (
          <Fragment key={s}>
            <td style={tdNumStyle}>{yoyCell(b.amount, pb.amount)}</td>
            <td style={tdNumStyle}>{yoyCell(b.customerCount, pb.customerCount)}</td>
          </Fragment>
        )
      })}
      <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: 600 }}>
        {yoyCell(total.amount, prevTotal.amount)}
      </td>
      <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>
        {yoyCell(total.customerCount, prevTotal.customerCount)}
      </td>
      <td style={{ ...tdNumStyle, color:'#888780' }}>—</td>
    </tr>
  )
}

// =====================================
// 過去 3 年売上表
// 行: 各年 + 平均
// 店舗ごと (西/南/合計) × 売上/客数/客単価/営業日数
// =====================================

function avgPastYears(pastYears: PastYearEntry[]): {
  byStore: Record<string, PastYearStoreEntry>
  total  : PastYearStoreEntry
} {
  const n = pastYears.length || 1
  const byStore: Record<string, PastYearStoreEntry> = {}
  STORES.forEach((s) => {
    let amt = 0, sou = 0, moc = 0, cust = 0, days = 0
    pastYears.forEach((py) => {
      const b = py.byStore[s]
      if (b) {
        amt += b.amount; sou += b.souzai; moc += b.mochi
        cust += b.customerCount; days += b.businessDays
      }
    })
    byStore[s] = {
      amount       : Math.round(amt / n),
      souzai       : Math.round(sou / n),
      mochi        : Math.round(moc / n),
      customerCount: Math.round(cust / n),
      businessDays : Math.round(days / n),
    }
  })
  let amt = 0, sou = 0, moc = 0, cust = 0, days = 0
  pastYears.forEach((py) => {
    amt += py.total.amount; sou += py.total.souzai; moc += py.total.mochi
    cust += py.total.customerCount; days += py.total.businessDays
  })
  return {
    byStore,
    total: {
      amount       : Math.round(amt / n),
      souzai       : Math.round(sou / n),
      mochi        : Math.round(moc / n),
      customerCount: Math.round(cust / n),
      businessDays : Math.round(days / n),
    },
  }
}

function Past3YearsTable({ pastYears, currentYear }: {
  pastYears: PastYearEntry[]
  currentYear?: PastYearEntry
}) {
  const avg = avgPastYears(pastYears)

  const renderCell = (e: PastYearStoreEntry | undefined) => {
    if (!e || (e.amount === 0 && e.customerCount === 0 && e.businessDays === 0)) {
      return { amt: '—', cust: '—', up: '—', days: '—' }
    }
    const up = e.customerCount > 0 ? Math.round(e.amount / e.customerCount) : 0
    return {
      amt : yen(e.amount),
      cust: `${e.customerCount.toLocaleString()}人`,
      up  : up > 0 ? yen(up) : '—',
      days: `${e.businessDays}日`,
    }
  }

  return (
    <div style={{ background:'white', borderRadius:'16px', overflow:'hidden',
      boxShadow:'0 2px 8px rgba(0,0,0,.04)' }}>
      <div style={{ padding:'12px 16px', borderBottom:'1px solid #F0ECE3',
        fontWeight:500, fontSize:'16px' }}>
        📈 過去3年売上表
      </div>
      <div style={{ overflowX:'auto' }}>
        <table style={{ width:'100%', minWidth:'820px',
          borderCollapse:'collapse', fontSize:'12px' }}>
          <thead>
            <tr>
              <th rowSpan={2} style={thStyle}>年</th>
              <th colSpan={4} style={thGroupStyle}>西店</th>
              <th colSpan={4} style={thGroupStyle}>南店</th>
              <th colSpan={4} style={thTotalGroupStyle}>本部合計</th>
            </tr>
            <tr>
              <th style={thSubStyle}>売上</th>
              <th style={thSubStyle}>客数</th>
              <th style={thSubStyle}>客単価</th>
              <th style={thSubStyle}>営業日</th>
              <th style={thSubStyle}>売上</th>
              <th style={thSubStyle}>客数</th>
              <th style={thSubStyle}>客単価</th>
              <th style={thSubStyle}>営業日</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>売上</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>客数</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>客単価</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>営業日</th>
            </tr>
          </thead>
          <tbody>
            {pastYears.map((py) => {
              const west  = renderCell(py.byStore[STORES[0]])
              const south = renderCell(py.byStore[STORES[1]])
              const tot   = renderCell(py.total)
              return (
                <tr key={py.year} style={{ borderTop:'1px solid #F0ECE3' }}>
                  <td style={{ ...tdStyle, fontWeight: 500, whiteSpace:'nowrap' }}>
                    {py.year}年
                  </td>
                  <td style={tdNumStyle}>{west.amt}</td>
                  <td style={tdNumStyle}>{west.cust}</td>
                  <td style={tdNumStyle}>{west.up}</td>
                  <td style={tdNumStyle}>{west.days}</td>
                  <td style={tdNumStyle}>{south.amt}</td>
                  <td style={tdNumStyle}>{south.cust}</td>
                  <td style={tdNumStyle}>{south.up}</td>
                  <td style={tdNumStyle}>{south.days}</td>
                  <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: 600 }}>{tot.amt}</td>
                  <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>{tot.cust}</td>
                  <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>{tot.up}</td>
                  <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>{tot.days}</td>
                </tr>
              )
            })}
            {currentYear && (() => {
              const west  = renderCell(currentYear.byStore[STORES[0]])
              const south = renderCell(currentYear.byStore[STORES[1]])
              const tot   = renderCell(currentYear.total)
              return (
                <tr style={{ background:'#F5EFE0', borderTop:'2px solid #E5E1D8',
                  fontWeight: 700 }}>
                  <td style={{ ...tdStyle, fontWeight: 700 }}>
                    今年 ({currentYear.year}年)
                  </td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{west.amt}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{west.cust}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{west.up}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{west.days}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{south.amt}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{south.cust}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{south.up}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{south.days}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{tot.amt}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{tot.cust}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{tot.up}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 700 }}>{tot.days}</td>
                </tr>
              )
            })()}
            {(() => {
              const west  = renderCell(avg.byStore[STORES[0]])
              const south = renderCell(avg.byStore[STORES[1]])
              const tot   = renderCell(avg.total)
              return (
                <tr style={{ background:'#FBF8F2', borderTop:'1px solid #E5E1D8' }}>
                  <td style={{ ...tdStyle, fontWeight: 600 }}>過去3年平均</td>
                  <td style={{ ...tdNumStyle, fontWeight: 600 }}>{west.amt}</td>
                  <td style={tdNumStyle}>{west.cust}</td>
                  <td style={tdNumStyle}>{west.up}</td>
                  <td style={tdNumStyle}>{west.days}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 600 }}>{south.amt}</td>
                  <td style={tdNumStyle}>{south.cust}</td>
                  <td style={tdNumStyle}>{south.up}</td>
                  <td style={tdNumStyle}>{south.days}</td>
                  <td style={{ ...tdNumStyle, fontWeight: 600 }}>{tot.amt}</td>
                  <td style={tdNumStyle}>{tot.cust}</td>
                  <td style={tdNumStyle}>{tot.up}</td>
                  <td style={tdNumStyle}>{tot.days}</td>
                </tr>
              )
            })()}
            {currentYear && (() => {
              // 今年 ÷ 過去3年平均 (売上・客数・客単価)。営業日は対象外。
              const ratioCell = (cur: number, base: number) => base > 0
                ? <span style={{ color: yoyColor(cur, base) }}>{pct(cur, base)}</span>
                : <span style={{ color: '#888780' }}>—</span>
              const upOf = (e?: PastYearStoreEntry) =>
                e && e.customerCount > 0 ? e.amount / e.customerCount : 0
              const ratio = (cy?: PastYearStoreEntry, av?: PastYearStoreEntry) => ({
                amt : ratioCell(cy?.amount        ?? 0, av?.amount        ?? 0),
                cust: ratioCell(cy?.customerCount ?? 0, av?.customerCount ?? 0),
                up  : ratioCell(upOf(cy), upOf(av)),
              })
              const west  = ratio(currentYear.byStore[STORES[0]], avg.byStore[STORES[0]])
              const south = ratio(currentYear.byStore[STORES[1]], avg.byStore[STORES[1]])
              const tot   = ratio(currentYear.total, avg.total)
              const dash  = <span style={{ color: '#888780' }}>—</span>
              return (
                <tr style={{ background:'#F1EBDA', borderTop:'2px solid #E5E1D8' }}>
                  <td style={{ ...tdStyle, fontWeight: 600 }}>対過去3年平均</td>
                  <td style={tdNumStyle}>{west.amt}</td>
                  <td style={tdNumStyle}>{west.cust}</td>
                  <td style={tdNumStyle}>{west.up}</td>
                  <td style={tdNumStyle}>{dash}</td>
                  <td style={tdNumStyle}>{south.amt}</td>
                  <td style={tdNumStyle}>{south.cust}</td>
                  <td style={tdNumStyle}>{south.up}</td>
                  <td style={tdNumStyle}>{dash}</td>
                  <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: 600 }}>{tot.amt}</td>
                  <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>{tot.cust}</td>
                  <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>{tot.up}</td>
                  <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>{dash}</td>
                </tr>
              )
            })()}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function DailyRow({ row, isTotal, isAvg, yoyAmt }: {
  row: RowData; isTotal?: boolean; isAvg?: boolean
  // 前年比セル専用の分子オーバーライド(途中経過の補正合計)。未指定なら curAmt をそのまま使う。
  yoyAmt?: number
}) {
  const total     = sumStores(row.byStore)
  const prevTotal = sumStores(row.prevByStore)
  const curAmt  = total.amount
  const prevAmt = prevTotal.amount
  const yoyCurAmt = yoyAmt ?? curAmt

  const bg = isTotal || isAvg ? '#FBF8F2'
    : row.dow === 0 ? '#FFF7F6'
    : row.dow === 6 ? '#F2F7FB'
    : 'white'
  const labelColor = isTotal || isAvg ? '#2C2C2A'
    : row.dow === 0 ? '#E24B4A'
    : row.dow === 6 ? '#1A5276'
    : '#2C2C2A'
  const weight = isTotal || isAvg ? 600 : 500
  // 0 は「データなし」として '—'。マイナス(餅売上 < もち注文分 の入力ミス)は
  // 隠すとロス率だけが跳ねて原因が分からないので、そのまま金額で出す。
  const cell = (n: number) => n !== 0 ? yen(n) : '—'

  return (
    <tr style={{ background: bg, borderTop: isAvg ? '2px solid #E5E1D8' : '1px solid #F0ECE3' }}>
      <td style={{ ...tdStyle, fontWeight: weight, color: labelColor, whiteSpace:'nowrap' }}>
        {row.label}
        {row.sublabel && (
          <span style={{ marginLeft:'4px', fontSize:'11px', color:'#888780' }}>
            ({row.sublabel})
          </span>
        )}
        {row.weather && (
          <span style={{ marginLeft:'4px', fontSize:'14px' }}
            title={row.weather}>
            {WEATHER_DISPLAY[row.weather]?.emoji ?? ''}
          </span>
        )}
      </td>
      {STORES.map((s) => {
        const b = row.byStore[s]
        return (
          <Fragment key={s}>
            <td style={tdNumStyle}>{cell(b?.amount ?? 0)}</td>
            <td style={tdNumStyle}>
              {b && b.customerCount > 0 ? `${b.customerCount}人` : '—'}
            </td>
          </Fragment>
        )
      })}
      <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: weight }}>
        {cell(curAmt)}
      </td>
      <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>
        {total.customerCount > 0 ? `${total.customerCount}人` : '—'}
      </td>
      <td style={{ ...tdNumStyle, color: yoyColor(yoyCurAmt, prevAmt) }}>
        {prevAmt > 0 ? pct(yoyCurAmt, prevAmt) : '—'}
      </td>
    </tr>
  )
}

// =====================================
// カテゴリ別ビュー: 表
// 列: 日付 | 西店惣菜 西店餅 | 南店惣菜 南店餅 | 本部合計(惣菜+餅) | 客数 | 前年比
// =====================================

interface RowData {
  key      : string
  label    : string
  sublabel?: string
  dow?     : number
  weather? : string | null
  byStore     : Record<string, Bucket>
  prevByStore : Record<string, Bucket>
}

function buildRows(data: ApiData): RowData[] {
  if (data.granularity === 'month') {
    const daily     = data.daily ?? []
    const prevDaily = data.prevDaily ?? []
    return daily.map((d, i) => {
      const p  = prevDaily[i]
      const dt = new Date(d.date)
      return {
        key        : d.date,
        label      : `${dt.getMonth()+1}/${dt.getDate()}`,
        sublabel   : ['日','月','火','水','木','金','土'][d.dow],
        dow        : d.dow,
        weather    : d.weather,
        byStore    : d.byStore,
        prevByStore: p?.byStore ?? {},
      }
    })
  }
  if (data.granularity === 'year') {
    const monthly     = data.monthly     ?? []
    const prevMonthly = data.prevMonthly ?? []
    return monthly.map((m, i) => ({
      key        : `m${m.month}`,
      label      : `${m.month}月`,
      byStore    : m.byStore,
      prevByStore: prevMonthly[i]?.byStore ?? {},
    }))
  }
  return [{
    key: 'd', label: data.label,
    byStore    : data.total.byStore,
    prevByStore: data.prevTotal.byStore,
  }]
}

function CategoryTable({ data }: { data: ApiData }) {
  const rows = useMemo(() => buildRows(data), [data])
  const totalRow: RowData = {
    key: 'TOTAL', label: '合計',
    byStore    : data.total.byStore,
    prevByStore: data.prevTotal.byStore,
  }

  return (
    <div style={{ background:'white', borderRadius:'16px', overflow:'hidden',
      boxShadow:'0 2px 8px rgba(0,0,0,.04)' }}>
      <div style={{ padding:'12px 16px', borderBottom:'1px solid #F0ECE3',
        fontWeight:500, fontSize:'16px' }}>
        📋 カテゴリ別 売上一覧
      </div>
      <div style={{ overflowX:'auto' }}>
        <table style={{ width:'100%', minWidth:'1100px',
          borderCollapse:'collapse', fontSize:'13px' }}>
          <thead>
            <tr>
              <th rowSpan={2} style={thStyle}>
                {data.granularity === 'year' ? '月' : '日付'}
              </th>
              <th colSpan={CATEGORY_COLUMNS.length} style={thGroupStyle}>西店</th>
              <th colSpan={CATEGORY_COLUMNS.length} style={thGroupStyle}>南店</th>
              <th rowSpan={2} style={{ ...thStyle, background:'#FBF8F2', minWidth:'90px' }}>
                本部合計
                <div style={{ fontSize:'10px', fontWeight:400 }}>(惣菜+餅)</div>
              </th>
              <th rowSpan={2} style={{ ...thStyle, background:'#FBF8F2', minWidth:'56px' }}>
                客数
              </th>
              <th rowSpan={2} style={{ ...thStyle, background:'#FBF8F2', minWidth:'56px' }}>
                前年比
              </th>
            </tr>
            <tr>
              {STORES.map((s) => (
                <Fragment key={s}>
                  {CATEGORY_COLUMNS.map((c) => (
                    <th key={c.key} style={thSubStyle}>{c.label}</th>
                  ))}
                </Fragment>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <CategoryRow key={r.key} row={r} />
            ))}
            <CategoryRow row={totalRow} isTotal
              yoyProjByStore={data.total.byStoreProjected} />
            <CategoryUnitPriceRow
              byStore={data.total.byStore}
              prevByStore={data.prevTotal.byStore}
              projByStore={data.total.byStoreProjected} />
            <CategoryYoYRow
              byStore={data.total.byStoreProjected ?? data.total.byStore}
              prevByStore={data.prevTotal.byStore} />
          </tbody>
        </table>
      </div>

      {data.pastYears && data.pastYears.length > 0 && (
        <CategoryPast3YearsTable pastYears={data.pastYears}
          currentYear={data.currentYear} />
      )}
    </div>
  )
}

// 店舗×カテゴリ別 前年比を各セルに表示する行
function CategoryYoYRow({ byStore, prevByStore }: {
  byStore    : Record<string, Bucket>
  prevByStore: Record<string, Bucket>
}) {
  const total     = sumStores(byStore)
  const prevTotal = sumStores(prevByStore)
  const curSM     = total.souzai     + total.mochi
  const prevSM    = prevTotal.souzai + prevTotal.mochi
  const yoyCell = (cur: number, prev: number) => prev > 0
    ? <span style={{ color: yoyColor(cur, prev) }}>{pct(cur, prev)}</span>
    : <span style={{ color: '#888780' }}>—</span>
  return (
    <tr style={{ background:'#FBF8F2', borderTop:'1px solid #E5E1D8' }}>
      <td style={{ ...tdStyle, fontWeight: 600 }}>前年比</td>
      {STORES.map((s) => {
        const b  = byStore[s]     ?? emptyBucket()
        const pb = prevByStore[s] ?? emptyBucket()
        return (
          <Fragment key={s}>
            {CATEGORY_COLUMNS.map((c) => (
              <td key={c.key} style={tdNumStyle}>{yoyCell(b[c.key], pb[c.key])}</td>
            ))}
          </Fragment>
        )
      })}
      <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: 600 }}>
        {yoyCell(curSM, prevSM)}
      </td>
      <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>
        {yoyCell(total.customerCount, prevTotal.customerCount)}
      </td>
      <td style={{ ...tdNumStyle, color:'#888780' }}>—</td>
    </tr>
  )
}

// カテゴリ別の過去3年売上表
// 店舗×カテゴリ別売上 + 合計 (惣菜+餅) + 客数 の構成
function CategoryPast3YearsTable({ pastYears, currentYear }: {
  pastYears: PastYearEntry[]
  currentYear?: PastYearEntry
}) {
  const avg = avgPastYears(pastYears)
  // 0 は「データなし」として '—'。マイナス(餅売上 < もち注文分 の入力ミス)は
  // 隠すとロス率だけが跳ねて原因が分からないので、そのまま金額で出す。
  const cell = (n: number) => n !== 0 ? yen(n) : '—'
  type Row = { key: string; label: string; isAvg?: boolean; isCurrent?: boolean;
    entry: {
      byStore: Record<string, PastYearStoreEntry>; total: PastYearStoreEntry
    } }
  const rows: Row[] = [
    ...pastYears.map((py) => ({
      key: String(py.year), label: `${py.year}年`,
      entry: { byStore: py.byStore, total: py.total },
    })),
    ...(currentYear ? [{
      key: 'CURRENT', label: `今年 (${currentYear.year}年)`, isCurrent: true,
      entry: { byStore: currentYear.byStore, total: currentYear.total },
    }] : []),
    { key: 'AVG', label: '過去3年平均', isAvg: true, entry: avg },
  ]
  return (
    <div style={{ background:'white', borderRadius:'16px', overflow:'hidden',
      boxShadow:'0 2px 8px rgba(0,0,0,.04)', marginTop:'12px' }}>
      <div style={{ padding:'12px 16px', borderBottom:'1px solid #F0ECE3',
        fontWeight:500, fontSize:'16px' }}>
        📈 過去3年売上 (カテゴリ別)
      </div>
      <div style={{ overflowX:'auto' }}>
        <table style={{ width:'100%', minWidth:'720px',
          borderCollapse:'collapse', fontSize:'12px' }}>
          <thead>
            <tr>
              <th rowSpan={2} style={thStyle}>年</th>
              <th colSpan={2} style={thGroupStyle}>西店</th>
              <th colSpan={2} style={thGroupStyle}>南店</th>
              <th rowSpan={2} style={{ ...thStyle, background:'#FBF8F2', minWidth:'90px' }}>
                本部合計
              </th>
              <th rowSpan={2} style={{ ...thStyle, background:'#FBF8F2', minWidth:'56px' }}>
                客数
              </th>
            </tr>
            <tr>
              <th style={thSubStyle}>惣菜</th>
              <th style={thSubStyle}>餅</th>
              <th style={thSubStyle}>惣菜</th>
              <th style={thSubStyle}>餅</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const sm = r.entry.total.souzai + r.entry.total.mochi
              const weight = r.isCurrent ? 700 : r.isAvg ? 600 : 500
              const bg = r.isCurrent ? '#F5EFE0'
                : r.isAvg ? '#FBF8F2' : 'white'
              const totalBg = r.isCurrent ? '#F5EFE0' : '#FBF8F2'
              const borderTop = r.isCurrent
                ? '2px solid #E5E1D8'
                : r.isAvg
                ? '1px solid #E5E1D8'
                : '1px solid #F0ECE3'
              return (
                <tr key={r.key} style={{ borderTop, background: bg }}>
                  <td style={{ ...tdStyle, fontWeight: weight,
                    whiteSpace:'nowrap' }}>{r.label}</td>
                  {STORES.map((s) => {
                    const b = r.entry.byStore[s]
                    return (
                      <Fragment key={s}>
                        <td style={{ ...tdNumStyle, fontWeight: r.isCurrent ? 700 : undefined }}>
                          {cell(b?.souzai ?? 0)}
                        </td>
                        <td style={{ ...tdNumStyle, fontWeight: r.isCurrent ? 700 : undefined }}>
                          {cell(b?.mochi ?? 0)}
                        </td>
                      </Fragment>
                    )
                  })}
                  <td style={{ ...tdNumStyle, background: totalBg,
                    fontWeight: weight }}>{cell(sm)}</td>
                  <td style={{ ...tdNumStyle, background: totalBg,
                    fontWeight: r.isCurrent ? 700 : undefined }}>
                    {r.entry.total.customerCount > 0
                      ? `${r.entry.total.customerCount.toLocaleString()}人` : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// カテゴリ別タブの客単価行
// 各セル: 店舗×カテゴリ売上 ÷ その店の客数
// 本部合計: (西店+南店 の 惣菜+餅) ÷ (西店+南店 客数)
function CategoryUnitPriceRow({ byStore, prevByStore, projByStore }: {
  byStore    : Record<string, Bucket>
  prevByStore: Record<string, Bucket>
  // 前年比セル専用(途中経過の補正合計)。未指定なら byStore をそのまま使う。
  projByStore?: Record<string, Bucket>
}) {
  const total     = sumStores(byStore)
  const prevTotal = sumStores(prevByStore)
  const projTotal = projByStore ? sumStores(projByStore) : total
  // 本部合計の客単価 = (惣菜+餅 全店合計) ÷ 客数全店合計
  const curSM   = total.souzai     + total.mochi
  const projSM  = projTotal.souzai + projTotal.mochi
  const prevSM  = prevTotal.souzai + prevTotal.mochi
  const curUP   = total.customerCount > 0     ? curSM  / total.customerCount     : 0
  const projUP  = projTotal.customerCount > 0 ? projSM / projTotal.customerCount : 0
  const prevUP  = prevTotal.customerCount > 0 ? prevSM / prevTotal.customerCount : 0
  const cell = (v: number) => v > 0 ? yen(Math.round(v)) : '—'
  return (
    <tr style={{ background:'#F1EBDA', borderTop:'2px solid #E5E1D8' }}>
      <td style={{ ...tdStyle, fontWeight: 600 }}>客単価</td>
      {STORES.map((s) => {
        const b = byStore[s] ?? emptyBucket()
        const cust = b.customerCount
        return (
          <Fragment key={s}>
            {CATEGORY_COLUMNS.map((c) => (
              // 支払手段(PayPay/商品券)は客単価の対象外
              c.unitPrice ? (
                <td key={c.key} style={{ ...tdNumStyle, fontWeight: 600 }}>
                  {cell(cust > 0 ? b[c.key] / cust : 0)}
                </td>
              ) : (
                <td key={c.key} style={{ ...tdNumStyle, color:'#888780' }}>—</td>
              )
            ))}
          </Fragment>
        )
      })}
      <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: 600 }}>
        {cell(curUP)}
      </td>
      <td style={{ ...tdNumStyle, background:'#FBF8F2', color:'#888780' }}>—</td>
      <td style={{ ...tdNumStyle, color: yoyColor(projUP, prevUP) }}>
        {prevUP > 0 ? pct(projUP, prevUP) : '—'}
      </td>
    </tr>
  )
}

function CategoryRow({ row, isTotal, yoyProjByStore }: {
  row: RowData; isTotal?: boolean
  // 前年比セル専用(途中経過の補正合計)。未指定なら row.byStore をそのまま使う。
  yoyProjByStore?: Record<string, Bucket>
}) {
  const total     = sumStores(row.byStore)
  const prevTotal = sumStores(row.prevByStore)
  const projTotal = yoyProjByStore ? sumStores(yoyProjByStore) : total
  // 本部合計と前年比は 惣菜 + 餅 ベース (花/その他は含めない)
  const curSM  = total.souzai     + total.mochi
  const projSM = projTotal.souzai + projTotal.mochi
  const prevSM = prevTotal.souzai + prevTotal.mochi

  const bg = isTotal ? '#FBF8F2'
    : row.dow === 0 ? '#FFF7F6'
    : row.dow === 6 ? '#F2F7FB'
    : 'white'
  const labelColor = isTotal ? '#2C2C2A'
    : row.dow === 0 ? '#E24B4A'
    : row.dow === 6 ? '#1A5276'
    : '#2C2C2A'
  const weight = isTotal ? 600 : 500

  // 0 は「データなし」として '—'。マイナス(餅売上 < もち注文分 の入力ミス)は
  // 隠すとロス率だけが跳ねて原因が分からないので、そのまま金額で出す。
  const cell = (n: number) => n !== 0 ? yen(n) : '—'

  return (
    <tr style={{ background: bg, borderTop:'1px solid #F0ECE3' }}>
      <td style={{ ...tdStyle, fontWeight: weight, color: labelColor, whiteSpace:'nowrap' }}>
        {row.label}
        {row.sublabel && (
          <span style={{ marginLeft:'4px', fontSize:'11px', color:'#888780' }}>
            ({row.sublabel})
          </span>
        )}
        {row.weather && (
          <span style={{ marginLeft:'4px', fontSize:'14px' }}
            title={row.weather}>
            {WEATHER_DISPLAY[row.weather]?.emoji ?? ''}
          </span>
        )}
      </td>
      {STORES.map((s) => {
        const b = row.byStore[s]
        return (
          <Fragment key={s}>
            {CATEGORY_COLUMNS.map((c) => (
              <td key={c.key} style={tdNumStyle}>{cell(b?.[c.key] ?? 0)}</td>
            ))}
          </Fragment>
        )
      })}
      <td style={{ ...tdNumStyle, background:'#FBF8F2',
        fontWeight: isTotal ? 600 : 500 }}>{cell(curSM)}</td>
      <td style={{ ...tdNumStyle, background:'#FBF8F2' }}>
        {total.customerCount > 0 ? `${total.customerCount}人` : '—'}
      </td>
      <td style={{ ...tdNumStyle, color: yoyColor(projSM, prevSM) }}>
        {prevSM > 0 ? pct(projSM, prevSM) : '—'}
      </td>
    </tr>
  )
}

function yoyColor(curr: number, prev: number): string {
  if (prev <= 0 || curr === 0) return '#888780'
  const ratio = curr / prev
  if (ratio >= 1.05) return '#3B6D11'
  if (ratio <= 0.95) return '#E24B4A'
  return '#2C2C2A'
}

// =====================================
// 曜日別ビュー: 棒グラフ
// =====================================

function DowChartView({ data }: { data: ApiData }) {
  if (!data.dow) {
    return (
      <div style={{ background:'white', borderRadius:'16px', padding:'40px',
        textAlign:'center', color:'#888780' }}>
        この粒度では曜日別表示は利用できません
      </div>
    )
  }
  return (
    <div style={{ background:'white', borderRadius:'16px', padding:'16px',
      boxShadow:'0 2px 8px rgba(0,0,0,.04)' }}>
      <div style={{ fontWeight:500, fontSize:'16px', marginBottom:'4px' }}>
        📊 曜日別 1日平均売上
      </div>
      <div style={{ fontSize:'13px', color:'#888780', marginBottom:'12px' }}>
        ※ {data.label} 内の各曜日の1日あたり平均（売上があった日のみで計算）
      </div>

      <Legend />

      {STORES.map((s) => (
        <DowBarChart key={s} name={s}
          entries={reorderDow(data.dow!.byStore[s] ?? emptyDow())} />
      ))}
    </div>
  )
}

function Legend() {
  return (
    <div style={{ display:'flex', gap:'14px', flexWrap:'wrap',
      marginBottom:'10px', fontSize:'13px', color:'#555' }}>
      {SEGMENTS.map((seg) => (
        <span key={seg.key} style={{ display:'flex', alignItems:'center', gap:'4px' }}>
          <span style={{ width:'14px', height:'14px', borderRadius:'3px',
            background: seg.color, display:'inline-block' }} />
          {seg.label}
        </span>
      ))}
    </div>
  )
}

function DowBarChart({ name, entries }: { name: string; entries: DowEntry[] }) {
  const maxAmount = Math.max(...entries.map((e) => e.avgAmount), 1)
  const seg = (e: DowEntry) => ({
    souzai: e.avgSouzai, mochi: e.avgMochi, hana: e.avgHana,
    other : Math.max(0, e.avgAmount - e.avgSouzai - e.avgMochi - e.avgHana),
  })

  return (
    <div style={{ marginTop:'12px', marginBottom:'8px' }}>
      <div style={{ fontSize:'15px', fontWeight:500, color:'#2C2C2A',
        marginBottom:'8px' }}>{name}</div>
      <div style={{ display:'flex', flexDirection:'column', gap:'6px',
        padding:'10px', background:'#FAFAFA', borderRadius:'8px' }}>
        {entries.map((e) => {
          const total = e.avgAmount
          const widthPct = total > 0 ? (total / maxAmount) * 100 : 0
          const labelColor = e.dow === 0 ? '#E24B4A' :
                              e.dow === 6 ? '#1A6FAF' : '#2C2C2A'
          const segs = seg(e)
          return (
            <div key={e.dow} style={{ display:'flex', alignItems:'center', gap:'8px' }}>
              <div style={{ width:'28px', fontSize:'14px', fontWeight:600,
                color: labelColor, textAlign:'center', flexShrink:0 }}>
                {e.label}
              </div>
              <div style={{ flex:1, position:'relative', height:'28px',
                background:'#EEE', borderRadius:'4px', overflow:'hidden' }}>
                {total > 0 && (
                  <div style={{ position:'absolute', left:0, top:0, bottom:0,
                    width: widthPct + '%', display:'flex',
                    borderRadius:'4px', overflow:'hidden' }}>
                    {SEGMENTS.map((s) => {
                      const v = segs[s.key]
                      if (v <= 0) return null
                      const pct = (v / total) * 100
                      const segWidthPx = (pct / 100) * widthPct
                      const showLabel = segWidthPx >= 8
                      return (
                        <div key={s.key}
                          title={`${s.label} ¥${Math.round(v).toLocaleString()} (${pct.toFixed(0)}%)`}
                          style={{ width: pct + '%', background: s.color,
                            display:'flex', alignItems:'center',
                            justifyContent:'center',
                            color:'white', fontSize:'11px', fontWeight:600,
                            overflow:'hidden', whiteSpace:'nowrap' }}>
                          {showLabel ? '¥' + Math.round(v).toLocaleString() : ''}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
              <div style={{ width:'92px', fontSize:'12px',
                textAlign:'right', flexShrink:0, lineHeight:1.3 }}>
                {e.days > 0 ? (
                  <>
                    <div style={{ fontWeight:600, color:'#2C2C2A' }}>
                      ¥{Math.round(total).toLocaleString()}
                    </div>
                    <div style={{ color:'#888780', fontSize:'11px' }}>
                      {e.avgCustomer}人 · {e.days}日
                    </div>
                  </>
                ) : (
                  <span style={{ color:'#888780' }}>—</span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// =====================================
// 天気別ビュー: 棒グラフ
// =====================================

const WEATHER_DISPLAY_ORDER = ['晴', '曇', '雨', '雪', '未記録'] as const

function emptyWeather(): WeatherEntry[] {
  return WEATHER_DISPLAY_ORDER.map((w) => ({
    weather: w, days: 0,
    totalAmount: 0, avgAmount: 0, avgSouzai: 0, avgMochi: 0, avgHana: 0, avgCustomer: 0,
  }))
}

function reorderWeather(entries: WeatherEntry[]): WeatherEntry[] {
  const byKey = new Map(entries.map((e) => [e.weather, e]))
  return WEATHER_DISPLAY_ORDER.map((w) => byKey.get(w) ?? {
    weather: w, days: 0,
    totalAmount: 0, avgAmount: 0, avgSouzai: 0, avgMochi: 0, avgHana: 0, avgCustomer: 0,
  })
}

function WeatherChartView({ data }: { data: ApiData }) {
  if (!data.weather) {
    return (
      <div style={{ background:'white', borderRadius:'16px', padding:'40px',
        textAlign:'center', color:'#888780' }}>
        この粒度では天気別表示は利用できません
      </div>
    )
  }
  return (
    <div style={{ background:'white', borderRadius:'16px', padding:'16px',
      boxShadow:'0 2px 8px rgba(0,0,0,.04)' }}>
      <div style={{ fontWeight:500, fontSize:'16px', marginBottom:'4px' }}>
        ☀️ 天気別 1日平均売上
      </div>
      <div style={{ fontSize:'13px', color:'#888780', marginBottom:'12px' }}>
        ※ {data.label} 内の各天気の1日あたり平均。天気が未入力の日は「未記録」に集計。
      </div>

      <Legend />

      {STORES.map((s) => (
        <WeatherBarChart key={s} name={s}
          entries={reorderWeather(data.weather!.byStore[s] ?? emptyWeather())} />
      ))}
    </div>
  )
}

function WeatherBarChart({ name, entries }: { name: string; entries: WeatherEntry[] }) {
  const maxAmount = Math.max(...entries.map((e) => e.avgAmount), 1)
  const seg = (e: WeatherEntry) => ({
    souzai: e.avgSouzai, mochi: e.avgMochi, hana: e.avgHana,
    other : Math.max(0, e.avgAmount - e.avgSouzai - e.avgMochi - e.avgHana),
  })

  return (
    <div style={{ marginTop:'12px', marginBottom:'8px' }}>
      <div style={{ fontSize:'15px', fontWeight:500, color:'#2C2C2A',
        marginBottom:'8px' }}>{name}</div>
      <div style={{ display:'flex', flexDirection:'column', gap:'6px',
        padding:'10px', background:'#FAFAFA', borderRadius:'8px' }}>
        {entries.map((e) => {
          const total = e.avgAmount
          const widthPct = total > 0 ? (total / maxAmount) * 100 : 0
          const disp = WEATHER_DISPLAY[e.weather] ?? { emoji: '', color: '#888780' }
          const segs = seg(e)
          return (
            <div key={e.weather} style={{ display:'flex', alignItems:'center', gap:'8px' }}>
              <div style={{ width:'72px', fontSize:'13px', fontWeight:600,
                color: disp.color, textAlign:'left', flexShrink:0,
                display:'flex', alignItems:'center', gap:'4px' }}>
                <span style={{ fontSize:'15px' }}>{disp.emoji}</span>
                {e.weather}
              </div>
              <div style={{ flex:1, position:'relative', height:'28px',
                background:'#EEE', borderRadius:'4px', overflow:'hidden' }}>
                {total > 0 && (
                  <div style={{ position:'absolute', left:0, top:0, bottom:0,
                    width: widthPct + '%', display:'flex',
                    borderRadius:'4px', overflow:'hidden' }}>
                    {SEGMENTS.map((s) => {
                      const v = segs[s.key]
                      if (v <= 0) return null
                      const pct = (v / total) * 100
                      const segWidthPx = (pct / 100) * widthPct
                      const showLabel = segWidthPx >= 8
                      return (
                        <div key={s.key}
                          title={`${s.label} ¥${Math.round(v).toLocaleString()} (${pct.toFixed(0)}%)`}
                          style={{ width: pct + '%', background: s.color,
                            display:'flex', alignItems:'center',
                            justifyContent:'center',
                            color:'white', fontSize:'11px', fontWeight:600,
                            overflow:'hidden', whiteSpace:'nowrap' }}>
                          {showLabel ? '¥' + Math.round(v).toLocaleString() : ''}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
              <div style={{ width:'92px', fontSize:'12px',
                textAlign:'right', flexShrink:0, lineHeight:1.3 }}>
                {e.days > 0 ? (
                  <>
                    <div style={{ fontWeight:600, color:'#2C2C2A' }}>
                      ¥{Math.round(total).toLocaleString()}
                    </div>
                    <div style={{ color:'#888780', fontSize:'11px' }}>
                      {e.avgCustomer}人 · {e.days}日
                    </div>
                  </>
                ) : (
                  <span style={{ color:'#888780' }}>—</span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// =====================================
// ロス ビュー (惣菜ロス / 餅ロス): 表
// 列: 日付 | 西店(出荷/売上/ロス率) | 南店(出荷/売上/ロス率) | 本部合計(出荷/売上/ロス率)
// 行: 各日 + 合計 (粒度=月のみ日別、粒度=年は月別、粒度=日は当日1行)
// ロス率 = (出荷 − 売上) / 出荷  (出荷=0 のときは「—」)
// kind で惣菜 / 餅を切替。売上は config の sold() で決める(餅はもち注文分を除く)
// =====================================

const LOSS_CONFIG = {
  souzai: {
    title    : '🥬 惣菜ロス 一覧',
    desc     : 'ロス率 = (惣菜出荷 − 惣菜売上) / 惣菜出荷',
    shipKey  : 'shipmentSouzai' as const,
    soldLabel: '売上',
    sold     : (b: Bucket) => b.souzai,
  },
  mochi: {
    title    : '🍡 餅ロス 一覧',
    desc     : 'ロス率 = (餅出荷 − 餅売上※) / 餅出荷　※もち注文分を除く',
    shipKey  : 'shipmentMochi'  as const,
    soldLabel: '売上(注文分除く)',
    // もち注文分は予約注文ぶんで店頭の売れ残りとは関係ないため、餅売上から除く。
    // もち注文分は餅売上の内訳なので通常はマイナスにならない。入力の取り違えで
    // マイナスになったときは丸めずそのまま出す(日別の合計が合計行と一致し、
    // 数字のおかしい日が見つけられる)。
    sold     : (b: Bucket) => b.mochi - b.mochiOrder,
  },
}
type LossKind = keyof typeof LOSS_CONFIG

function lossRate(shipment: number, sales: number): number | null {
  if (shipment <= 0) return null
  return (shipment - sales) / shipment
}

function lossColor(rate: number | null): string {
  if (rate == null) return '#888780'
  if (rate >= 0.15) return '#E24B4A'
  if (rate >= 0.08) return '#C47A2C'
  return '#3B6D11'
}

function fmtPct(rate: number | null): string {
  if (rate == null) return '—'
  return (rate * 100).toFixed(1) + '%'
}

function LossTable({ data, kind }: { data: ApiData; kind: LossKind }) {
  const cfg = LOSS_CONFIG[kind]
  const rows = useMemo(() => buildRows(data), [data])
  const totalRow: RowData = {
    key: 'TOTAL', label: '合計',
    byStore    : data.total.byStore,
    prevByStore: data.prevTotal.byStore,
  }

  return (
    <div style={{ background:'white', borderRadius:'16px', overflow:'hidden',
      boxShadow:'0 2px 8px rgba(0,0,0,.04)' }}>
      <div style={{ padding:'12px 16px', borderBottom:'1px solid #F0ECE3',
        fontWeight:500, fontSize:'16px' }}>
        {cfg.title}
      </div>
      <div style={{ padding:'8px 16px', fontSize:'12px', color:'#888780',
        borderBottom:'1px solid #F0ECE3' }}>
        {cfg.desc}
      </div>
      <div style={{ overflowX:'auto' }}>
        <table style={{ width:'100%', minWidth:'780px',
          borderCollapse:'collapse', fontSize:'13px' }}>
          <thead>
            <tr>
              <th rowSpan={2} style={thStyle}>
                {data.granularity === 'year' ? '月' : '日付'}
              </th>
              <th colSpan={3} style={thGroupStyle}>西店</th>
              <th colSpan={3} style={thGroupStyle}>南店</th>
              <th colSpan={3} style={thTotalGroupStyle}>本部合計</th>
            </tr>
            <tr>
              <th style={thSubStyle}>出荷</th>
              <th style={thSubStyle}>{cfg.soldLabel}</th>
              <th style={thSubStyle}>ロス率</th>
              <th style={thSubStyle}>出荷</th>
              <th style={thSubStyle}>{cfg.soldLabel}</th>
              <th style={thSubStyle}>ロス率</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>出荷</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>{cfg.soldLabel}</th>
              <th style={{ ...thSubStyle, background:'#FBF8F2' }}>ロス率</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <LossRow key={r.key} row={r} cfg={cfg} />
            ))}
            <LossRow row={totalRow} cfg={cfg} isTotal />
          </tbody>
        </table>
      </div>
    </div>
  )
}

function LossRow({ row, cfg, isTotal }: {
  row: RowData; cfg: typeof LOSS_CONFIG[LossKind]; isTotal?: boolean
}) {
  const total = sumStores(row.byStore)
  const curShip = total[cfg.shipKey]
  const curSold = cfg.sold(total)
  const curRate = lossRate(curShip, curSold)

  const bg = isTotal ? '#FBF8F2'
    : row.dow === 0 ? '#FFF7F6'
    : row.dow === 6 ? '#F2F7FB'
    : 'white'
  const labelColor = isTotal ? '#2C2C2A'
    : row.dow === 0 ? '#E24B4A'
    : row.dow === 6 ? '#1A5276'
    : '#2C2C2A'
  const weight = isTotal ? 600 : 500
  // 0 は「データなし」として '—'。マイナス(餅売上 < もち注文分 の入力ミス)は
  // 隠すとロス率だけが跳ねて原因が分からないので、そのまま金額で出す。
  const cell = (n: number) => n !== 0 ? yen(n) : '—'

  return (
    <tr style={{ background: bg, borderTop:'1px solid #F0ECE3' }}>
      <td style={{ ...tdStyle, fontWeight: weight, color: labelColor, whiteSpace:'nowrap' }}>
        {row.label}
        {row.sublabel && (
          <span style={{ marginLeft:'4px', fontSize:'11px', color:'#888780' }}>
            ({row.sublabel})
          </span>
        )}
        {row.weather && (
          <span style={{ marginLeft:'4px', fontSize:'14px' }}
            title={row.weather}>
            {WEATHER_DISPLAY[row.weather]?.emoji ?? ''}
          </span>
        )}
      </td>
      {STORES.map((s) => {
        const b = row.byStore[s] ?? emptyBucket()
        const ship = b[cfg.shipKey]
        const sold = cfg.sold(b)
        const rate = lossRate(ship, sold)
        return (
          <Fragment key={s}>
            <td style={tdNumStyle}>{cell(ship)}</td>
            <td style={tdNumStyle}>{cell(sold)}</td>
            <td style={{ ...tdNumStyle, color: lossColor(rate), fontWeight: rate != null ? 600 : 400 }}>
              {fmtPct(rate)}
            </td>
          </Fragment>
        )
      })}
      <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: weight }}>
        {cell(curShip)}
      </td>
      <td style={{ ...tdNumStyle, background:'#FBF8F2', fontWeight: weight }}>
        {cell(curSold)}
      </td>
      <td style={{ ...tdNumStyle, background:'#FBF8F2',
        color: lossColor(curRate), fontWeight: curRate != null ? 600 : 400 }}>
        {fmtPct(curRate)}
      </td>
    </tr>
  )
}

function PeriodPicker({ granularity, ref_, onChange }: {
  granularity: Granularity
  ref_       : string
  onChange   : (r: string) => void
}) {
  const [y, m] = ref_.split('-').map(Number)

  if (granularity === 'year') {
    const currentYear = new Date().getFullYear()
    const years: number[] = []
    for (let yy = currentYear + 1; yy >= 2020; yy--) years.push(yy)
    return (
      <select value={y} onChange={(e) => onChange(`${e.target.value}-01-01`)}
        style={pickerStyle}>
        {years.map((yy) => (
          <option key={yy} value={yy}>{yy}年</option>
        ))}
      </select>
    )
  }
  if (granularity === 'day') {
    return (
      <input type="date" value={ref_}
        onChange={(e) => e.target.value && onChange(e.target.value)}
        style={pickerStyle} />
    )
  }
  const value = `${y}-${String(m).padStart(2, '0')}`
  return (
    <input type="month" value={value}
      onChange={(e) => {
        if (!e.target.value) return
        onChange(e.target.value + '-01')
      }}
      style={pickerStyle} />
  )
}

const thStyle: React.CSSProperties = {
  padding:'8px 6px', borderBottom:'1.5px solid #E5E1D8',
  fontSize:'12px', fontWeight:500, color:'#2C2C2A',
  background:'#FAF8F3', whiteSpace:'nowrap',
}
const thGroupStyle: React.CSSProperties = { ...thStyle, textAlign:'center' }
const thTotalGroupStyle: React.CSSProperties = { ...thStyle, textAlign:'center', background:'#FBF8F2' }
const thSubStyle: React.CSSProperties = {
  padding:'4px 6px', borderBottom:'1.5px solid #E5E1D8',
  fontSize:'11px', fontWeight:400, color:'#888780',
  background:'#FAF8F3', whiteSpace:'nowrap', textAlign:'center',
}
const tdStyle: React.CSSProperties = {
  padding:'6px 8px', fontSize:'13px', color:'#2C2C2A',
}
const tdNumStyle: React.CSSProperties = {
  padding:'6px 8px', fontSize:'13px', color:'#2C2C2A',
  textAlign:'right', whiteSpace:'nowrap',
}
const pickerStyle: React.CSSProperties = {
  padding:'10px 14px', fontSize:'15px',
  border:'1.5px solid #E5E1D8', borderRadius:'10px',
  background:'white', fontFamily:'inherit',
  color:'#2C2C2A', cursor:'pointer',
}
const navBtn: React.CSSProperties = {
  width:'40px', height:'40px', borderRadius:'10px',
  background:'#F5F1EA', border:'none', fontSize:'22px',
  cursor:'pointer', fontFamily:'inherit', color:'#2C2C2A',
}

function Center({ children, error }: { children: React.ReactNode; error?: boolean }) {
  return (
    <div style={{ display:'flex', alignItems:'center', justifyContent:'center',
      minHeight:'100vh',
      color: error ? '#E24B4A' : '#888780',
      fontFamily:"'BIZ UDPGothic',-apple-system,'Hiragino Sans','Yu Gothic',sans-serif" }}>
      {children}
    </div>
  )
}

export default function BossAnalyticsPage() {
  return (
    <Suspense fallback={<Center>読み込み中...</Center>}>
      <AnalyticsContent />
    </Suspense>
  )
}
