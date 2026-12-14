export function truncateWellFormed(value: string, maxUnits: number): string {
	if (value.length <= maxUnits) return value.toWellFormed();
	let end = Math.max(0, maxUnits);
	if (end > 0 && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--;
	return value.slice(0, end).toWellFormed();
}
