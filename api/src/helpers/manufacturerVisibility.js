// api/src/helpers/manufacturerVisibility.js
// Single source of truth for which items a MANUFACTURER user may see.
// An item is visible to its assigned manufacturer only once it has been
// marked ordered AND has left Pending Funding.

export const MANUFACTURER_HIDDEN_STAGES = ['PENDING_FUNDING'];

// Prisma where-fragment for OrderItem queries scoped to one manufacturer.
export function manufacturerItemWhere(manufacturerId) {
  return {
    manufacturerId,
    isOrdered: true,
    currentStage: { notIn: MANUFACTURER_HIDDEN_STAGES },
  };
}

// In-memory check for an item row (needs manufacturerId, isOrdered, currentStage).
export function isItemVisibleToManufacturer(item, manufacturerId) {
  if (!item || !manufacturerId) return false;
  if (item.manufacturerId !== manufacturerId) return false;
  if (item.isOrdered !== true) return false;
  if (MANUFACTURER_HIDDEN_STAGES.includes(item.currentStage || 'PENDING_FUNDING')) return false;
  return true;
}

// Prisma select fields needed by isItemVisibleToManufacturer.
export const MANUFACTURER_VISIBILITY_SELECT = {
  manufacturerId: true,
  isOrdered: true,
  currentStage: true,
};
