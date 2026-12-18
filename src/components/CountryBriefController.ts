import { IS_EMBEDDED_PREVIEW } from '@/utils/embedded-preview';
import { toReservoirLevelsSnapshot } from '@/services/climate/reservoir-levels';
import { ZodError } from 'zod';
import type { ChinaDecisionSignalSnapshot } from '../../shared/china-decision-signals';
import type { ChinaCountrySummaryData, CountryBriefPanel, StockIndexData } from './CountryBriefPanel';
import type { BriefSectionId } from '../../shared/country-brief-sections';
import type { CountryBriefSource } from '@/services/country-brief-source';
import { CountrySectionError } from '@/services/country-brief-error';
import { combineAbortSignals } from '@/services/timeout-signal';
import { getImfCountryBundle, buildImfEconomicIndicators, selectImfCountryBundle, type ImfBootstrapPayload, type ImfCountryBundle } from '@/services/imf-country-data';
import { fetchCountryMarkets, protoToMarket } from '@/services/prediction';
import { countryNo2Activity, projectNo2ActivitySnapshot } from '@/services/economic/no2-activity';
import { toApiUrl } from '@/services/runtime';

export type CountrySectionStatus =
  | { state: 'loading' }
  | { state: 'ready'; value: unknown }
  | { state: 'locked' | 'unavailable'; reason: string };
export type CountryBriefSnapshot = { countryCode: string; revision: number; sections: Partial<Record<BriefSectionId | 'stock', CountrySectionStatus>> };

type HousingPayload = { data?: {
  bisDsr?: { entries?: Array<{ countryCode: string; dsrPct: number; change: number | null; period: string }> };
  bisPropertyResidential?: { entries?: Array<{ countryCode: string; indexValue: number; qoqChange: number | null; yoyChange: number | null; period: string }> };
  bisPropertyCommercial?: { entries?: Array<{ countryCode: string; indexValue: number; qoqChange: number | null; yoyChange: number | null; period: string }> };
} };
const EURO_AREA = new Set(['DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'IE', 'PT', 'GR', 'FI', 'SK', 'SI', 'LV', 'LT', 'EE', 'CY', 'MT', 'LU', 'HR']);
export function projectCountryHousing(body: HousingPayload, code: string) {
  const pick = <T extends { countryCode: string }>(entries: T[] | undefined): T | null => entries?.find(e => e.countryCode === code) ?? (EURO_AREA.has(code) ? entries?.find(e => e.countryCode === 'XM') : null) ?? null;
  const res = pick(body.data?.bisPropertyResidential?.entries);
  const com = pick(body.data?.bisPropertyCommercial?.entries);
  const dsr = pick(body.data?.bisDsr?.entries);
  return {
    residential: res ? { indexValue: res.indexValue, qoqChange: res.qoqChange, yoyChange: res.yoyChange, period: res.period } : null,
    commercial: com ? { indexValue: com.indexValue, qoqChange: com.qoqChange, yoyChange: com.yoyChange, period: com.period } : null,
    dsr: dsr ? { dsrPct: dsr.dsrPct, change: dsr.change, period: dsr.period } : null,
  };
}

export class CountryBriefController {
  private request = new AbortController();
  private premiumRequest = new AbortController();
  private snapshot: CountryBriefSnapshot = { countryCode: '', revision: 0, sections: {} };
  constructor(private readonly source: CountryBriefSource, private readonly panel: CountryBriefPanel, private readonly changed: (snapshot: CountryBriefSnapshot) => void = () => {}) {}

  dispose(): void { this.request.abort(); this.premiumRequest.abort(); this.snapshot.revision++; }

  private async read<T>(id: BriefSectionId | 'stock', load: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void, premium = false): Promise<T | null> {
    const revision = this.snapshot.revision;
    const signal = combineAbortSignals([this.request.signal, this.panel.signal ?? new AbortController().signal, ...(premium ? [this.premiumRequest.signal] : [])]);
    const current = () => !signal.aborted && revision === this.snapshot.revision && this.panel.getCode() === this.snapshot.countryCode;
    this.snapshot.sections[id] = { state: 'loading' };
    this.changed(this.snapshot);
    let phase: 'load' | 'apply' = 'load';
    try {
      const value = await load(signal);
      if (!current()) return null;
      phase = 'apply';
      apply(value);
      this.snapshot.sections[id] = { state: 'ready', value };
      return value;
    } catch (error) {
      if (!current()) return null;
      const state = error instanceof CountrySectionError ? error.state : 'unavailable';
      const reason = state === 'locked' ? '该数据源暂不可用。' : '该板块暂时无法加载，请稍后重试。';
      let category: 'display_failure' | 'locked' | 'unavailable_response' | 'timeout' | 'invalid_response' | 'unknown_load_failure' = phase === 'apply' ? 'display_failure' : 'unknown_load_failure';
      try {
        category = phase === 'apply' ? 'display_failure'
          : state === 'locked' ? 'locked'
          : error instanceof CountrySectionError ? 'unavailable_response'
          : error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout'
          : error instanceof SyntaxError || error instanceof ZodError ? 'invalid_response'
          : 'unknown_load_failure';
      } catch {}
      try {
        console.warn('[CountryBriefController] section failed', { section: id, phase, category });
      } catch {}
      this.snapshot.sections[id] = { state, reason };
      if (id !== 'stock') this.panel.setSectionFailure?.(id, state, reason);
      
      return null;
    } finally { if (current()) this.changed(this.snapshot); }
  }

  hydrate(countryCode: string, countryName: string, updated?: { stock?: (stock: StockIndexData & { fetchedAt: string }) => void; imf?: (bundle: ImfCountryBundle) => void }) {
    this.dispose();
    this.request = new AbortController();
    this.premiumRequest = new AbortController();
    this.snapshot = { countryCode, revision: this.snapshot.revision, sections: {} };
    const code = countryCode.toUpperCase();
    let latestStock: StockIndexData | null = null;
    const stockPromise = this.read('stock', async signal => {
      const stock = await this.source.market.getCountryStockIndex({ countryCode: code }, { signal });
      return { ...stock, price: String(stock.price), weekChangePercent: String(stock.weekChangePercent) };
    }, stock => { latestStock = stock; this.panel.updateStock(stock); updated?.stock?.(stock); });
    const imfPromise = this.read<ImfCountryBundle & { missing?: string[] }>('economic', async signal => {
      if (this.source.mode === 'website') return getImfCountryBundle(code);
      const body = await this.source.fetch('https://www.worldmonitor.app/api/bootstrap?keys=imfMacro,imfGrowth,imfLabor,imfExternal', { signal }).then(res => res.json()) as { data?: ImfBootstrapPayload; missing?: string[] };
      return { ...selectImfCountryBundle(body.data, code, 0), missing: body.missing ?? [] };
    }, bundle => { this.panel.updateEconomicIndicators?.(buildImfEconomicIndicators(bundle)); this.panel.setSectionCoverage?.('economic', bundle.missing ?? []); if (latestStock) this.panel.updateStock(latestStock); updated?.imf?.(bundle); });
    void this.read('facts', signal => this.source.intelligence.getCountryFacts({ countryCode: code }, { signal }), facts => this.panel.updateCountryFacts?.({ ...facts, population: Number(facts.population) }));
    void this.read('energy', signal => this.source.intelligence.getCountryEnergyProfile({ countryCode: code }, { signal }), energy => this.panel.updateEnergyProfile?.(energy));
    // The hosted brief reads reservoirs after its country signal families, so context never takes their read budget.
    if (this.source.mode === 'website') this.readReservoirContext(code);
    void this.read('maritime', signal => this.source.intelligence.getCountryPortActivity({ countryCode: code }, { signal }), maritime => this.panel.updateMaritimeActivity?.(maritime));
    void this.read('activity', async signal => {
      const snapshot = projectNo2ActivitySnapshot(await this.source.economic.getNo2Activity({ countryCode: code, regionId: '', kind: 'NO2_REGION_KIND_COUNTRY' }, { signal }));
      if (!snapshot) throw new Error('NO2 activity unavailable');
      return { region: countryNo2Activity(snapshot, code), stale: snapshot.stale, attribution: snapshot.attribution };
    }, reading => this.panel.updateNo2Activity?.(reading));
    void this.read('markets', async signal => {
      if (this.source.mode === 'website') {
        let fetchedAt: number | undefined;
        const markets = await fetchCountryMarkets(countryName, code, metadata => { fetchedAt = metadata.fetchedAt; });
        return { markets, fetchedAt };
      }
      const response = await this.source.prediction.listPredictionMarkets({ category: `country:${code}`, query: '', pageSize: 5, cursor: '', minLiquidity: 0 }, { signal });
      if (!response.dataAvailable) throw new Error('Country markets unavailable');
      return { markets: response.markets.map(protoToMarket).filter(m => !m.endDate || Date.parse(m.endDate) > Date.now()).slice(0, 5), fetchedAt: response.fetchedAt };
    }, result => this.panel.updateMarkets(result.markets, { fetchedAt: result.fetchedAt }));
    if (this.source.mode === 'host' || !IS_EMBEDDED_PREVIEW) void this.read('housing', async signal => {
      const url = this.source.mode === 'host' ? 'https://www.worldmonitor.app/api/bootstrap?keys=bisDsr,bisPropertyResidential,bisPropertyCommercial' : toApiUrl('/api/bootstrap?keys=bisDsr,bisPropertyResidential,bisPropertyCommercial');
      const response = await this.source.fetch(url, { signal });
      if (!response.ok) throw new Error('Housing unavailable');
      const body = await response.json() as HousingPayload & { missing?: string[] };
      return { ...projectCountryHousing(body, code), missing: body.missing ?? [] };
    }, housing => { this.panel.updateHousingCycle?.(housing); this.panel.setSectionCoverage?.('housing', housing.missing); });
    this.refreshPremium();
    return { stockPromise, imfPromise };
  }

  // Strategic Water Levels context beside the energy mix. Context only, so a failed read
  // leaves the section as it was instead of marking it failed.
  readReservoirContext(code: string): void {
    const revision = this.snapshot.revision;
    void Promise.resolve().then(() => this.source.reservoirLevels(code, this.request.signal))
      .then(response => {
        if (revision !== this.snapshot.revision || this.panel.getCode() !== code) return;
        const reservoirs = toReservoirLevelsSnapshot(response)?.reservoirs ?? [];
        this.panel.updateReservoirContext?.(code, reservoirs.filter(r => r.country.toUpperCase() === code));
      })
      .catch(() => {});
  }

  refreshPremium(): void {
    this.premiumRequest.abort();
    this.premiumRequest = new AbortController();
  }
}

export function projectChinaCountrySummary(snapshot: ChinaDecisionSignalSnapshot): ChinaCountrySummaryData {
  return { groups: snapshot.groups.map(group => ({
    id: group.id, state: group.state, unavailableReason: group.reason ?? undefined,
    signals: group.items.map(item => {
      const translation = item.metadata.translation as { state?: unknown } | null;
      const supersession = item.metadata.supersession as { state?: unknown } | null;
      return {
        label: item.label, value: item.summary, source: `${item.sourceName} · ${item.publisherType.replace(/_/g, ' ')}`,
        sourceUrl: item.sourceUrl ?? undefined, observedAt: item.observedAt ?? undefined, publishedAt: item.publishedAt ?? undefined, effectiveAt: item.effectiveAt ?? undefined,
        status: typeof supersession?.state === 'string' ? supersession.state : undefined,
        translationState: typeof translation?.state === 'string' ? translation.state.replace(/_/g, ' ') : undefined,
        publisherType: item.publisherType, lineageId: item.lineageId, provenance: item.provenance, stale: item.stale,
      };
    }),
  })) };
}
