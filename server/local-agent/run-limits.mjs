const invalid = message => Object.assign(new Error(message), { code: 400 });
const integer = (value, fallback, min, max, name) => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(`إعداد ${name} غير صالح.`);
  return value;
};
export function executionLimits(input) {
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) throw invalid('إعداد التنفيذ غير صالح.');
  const value = input || {};
  const runtime = value.runtime ?? 'docker';
  if (!['docker', 'windows'].includes(runtime)) throw invalid('اختر بيئة تنفيذ معروفة.');
  const timeoutMinutes = integer(value.timeoutMinutes, 0, 0, 1440, 'مدة التنفيذ');
  if (timeoutMinutes !== 0 && timeoutMinutes < 5) throw invalid('مدة التنفيذ تكون صفرًا دون حد، أو خمس دقائق فأكثر.');
  for (const name of ['browserTools', 'teamMode']) if (value[name] !== undefined && typeof value[name] !== 'boolean') throw invalid('خيار أدوات التنفيذ غير صالح.');
  return { runtime, timeoutMinutes, timeoutMs: timeoutMinutes * 60_000,
    maxTurns: integer(value.maxTurns, 100, 1, 300, 'خطوات المحرك'),
    memoryMb: integer(value.memoryMb, 3072, 512, 32768, 'الذاكرة'),
    cpus: integer(value.cpus, 2, 1, 16, 'المعالجات'), browserTools: value.browserTools === true, teamMode: value.teamMode === true };
}
export function concurrentLimit(value = process.env.SOWALIF_MAX_CONCURRENT) {
  return value === undefined || value === '' ? 2 : integer(Number(value), 2, 1, 4, 'المهام المتوازية');
}
