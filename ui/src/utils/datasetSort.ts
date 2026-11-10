export const datasetSortOptions = [
  { value: 'newest', label: 'Most recently added' },
  { value: 'oldest', label: 'Oldest added' },
  { value: 'name-asc', label: 'Name (A–Z)' },
  { value: 'name-desc', label: 'Name (Z–A)' },
] as const;

export type DatasetSortOrder = (typeof datasetSortOptions)[number]['value'];

export function isDatasetSortOrder(value: unknown): value is DatasetSortOrder {
  return datasetSortOptions.some(option => option.value === value);
}
