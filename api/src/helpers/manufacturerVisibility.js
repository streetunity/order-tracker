// api/src/helpers/manufacturerVisibility.js
// Single source of truth for which items a MANUFACTURER user may see.
// An item is visible to its assigned manufacturer once it has left
// Pending Funding. Whether it has been marked "ordered" does not matter.
// (Reverted 2026-12: briefly also required isOrdered === true.)

export const MANUFACTURER_HIDDEN_STAGES = ['PENDING_FUNDING'];

// Prisma where-fragment for OrderItem queries scoped to one manufacturer.
export function manufacturerItemWhere(manufacturerId) {
  return {
    manufacturerId,
    currentStage: { notIn: MANUFACTURER_HIDDEN_STAGES },
  };
}

// In-memory check for an item row (needs manufacturerId, currentStage).
export function isItemVisibleToManufacturer(item, manufacturerId) {
  if (!item || !manufacturerId) return false;
  if (item.manufacturerId !== manufacturerId) return false;
  if (MANUFACTURER_HIDDEN_STAGES.includes(item.currentStage || 'PENDING_FUNDING')) return false;
  return true;
}

// Prisma select fields needed by isItemVisibleToManufacturer.
export const MANUFACTURER_VISIBILITY_SELECT = {
  manufacturerId: true,
  isOrdered: true,
  currentStage: true,
};
