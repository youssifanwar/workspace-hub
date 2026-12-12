/**
 * Arabic counts of hours read wrong when a number is just glued to a plural
 * word: 1 is "ساعة واحدة", 2 is "ساعتين", 3-10 take "ساعات", and 11 and above
 * go back to a singular "ساعة". English only needs the one/many split.
 */
export function formatHoursLabel(hours: number, english: boolean): string {
  const value = Math.round(hours * 100) / 100;
  const text = Number.isInteger(value) ? String(value) : value.toFixed(2);

  if (english) {
    return value === 1 ? "1 hour" : `${text} hours`;
  }

  if (value === 1) return "ساعة واحدة";
  if (value === 2) return "ساعتين";

  const whole = Math.trunc(value);
  const rest =
    Math.abs(value - whole) > 0.001
      ? ` و${Math.round((value - whole) * 60)} دقيقة`
      : "";

  if (whole >= 3 && whole <= 10) return `${text} ساعات${rest}`;
  return `${text} ساعة${rest}`;
}

/**
 * Room and product names are stored bilingual as "عربي | English", so a screen
 * in one language shows only its own half instead of mixing scripts.
 */
export function pickLocalizedName(
  name: string | null | undefined,
  english: boolean,
): string {
  const raw = (name ?? "").trim();
  if (!raw) return "";

  const parts = raw.split("|").map((part) => part.trim());
  if (parts.length < 2) return raw;

  const arabic = parts[0];
  const latin = parts.slice(1).join(" | ").trim();

  return english ? latin || arabic : arabic || latin;
}
