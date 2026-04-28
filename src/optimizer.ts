import { JBIItem, PlacedItem, TrailerConfig, Trip } from "./types";

export function calculateOptimizer(initialItems: JBIItem[], trailer: TrailerConfig): Trip[] {
  // 1. Подготовка списка всех деталей
  let flatItems: JBIItem[] = [];
  initialItems.forEach(group => {
    for (let i = 0; i < group.count; i++) {
      flatItems.push({ ...group, count: 1 });
    }
  });

  if (flatItems.length === 0) return [];

  // 2. Имитация отжига для поиска лучшей последовательности укладки
  let currentOrder = shuffle([...flatItems]);
  // Начальный нагрев: сначала тяжелые и длинные
  currentOrder.sort((a, b) => b.weight * b.length - a.weight * a.length);

  let bestTrips = packItems(currentOrder, trailer);
  let bestScore = calculateScore(bestTrips, trailer);

  let temp = 1000;
  const coolingRate = 0.94;
  const iterations = 600;

  for (let step = 0; step < iterations; step++) {
    const nextOrder = [...currentOrder];
    const idxA = Math.floor(Math.random() * nextOrder.length);
    const idxB = Math.floor(Math.random() * nextOrder.length);
    [nextOrder[idxA], nextOrder[idxB]] = [nextOrder[idxB], nextOrder[idxA]];

    const nextTrips = packItems(nextOrder, trailer);
    const nextScore = calculateScore(nextTrips, trailer);

    if (nextScore < bestScore || Math.random() < Math.exp((bestScore - nextScore) / temp)) {
      currentOrder = nextOrder;
      if (nextScore < bestScore) {
        bestScore = nextScore;
        bestTrips = nextTrips;
      }
    }
    temp *= coolingRate;
  }

  return bestTrips;
}

function packItems(order: JBIItem[], trailer: TrailerConfig): Trip[] {
  const trips: Trip[] = [];
  let remaining = order.map(it => ({ ...it }));

  while (remaining.length > 0) {
    let currentTripItems: PlacedItem[] = [];
    let currentWeight = 0;
    const stillRemaining: JBIItem[] = [];

    // Приоритетно пытаемся упаковать "тяжелые" фундаментные блоки в этот рейс
    const foundationItems = remaining.filter(it => it.code === "ПТ" || it.code === "ПШЛ-1");
    const otherItems = remaining.filter(it => it.code !== "ПТ" && it.code !== "ПШЛ-1");

    for (const item of [...foundationItems, ...otherItems]) {
      if (currentWeight + item.weight <= trailer.maxWeight) {
        // Определяем возможные повороты
        let rotations = [{ l: item.length, w: item.width }];
        if (item.code !== "ПШЛ-1") {
            rotations.push({ l: item.width, w: item.length });
        } else {
            rotations = [{ l: 2830, w: 2030 }]; // Шахта только так
        }

        let bestPos: PlacedItem | null = null;
        let minCgDist = Infinity;

        for (const rot of rotations) {
            if (rot.w > trailer.totalWidth) continue;

            const pos = findPhysicalSpot(currentTripItems, { ...item, length: rot.l, width: rot.w }, trailer);
            if (pos) {
                const distToIdeal = Math.abs((pos.x + pos.length / 2) - trailer.idealCGFromRear);
                if (distToIdeal < minCgDist) {
                    minCgDist = distToIdeal;
                    bestPos = pos;
                }
            }
        }

        if (bestPos) {
          currentTripItems.push(bestPos);
          currentWeight += item.weight;
        } else {
          stillRemaining.push(item);
        }
      } else {
        stillRemaining.push(item);
      }
    }

    if (currentTripItems.length > 0) {
      trips.push(createTrip(trips.length + 1, currentTripItems, trailer));
    } else {
      if (remaining.length > 0) stillRemaining.push(remaining.shift()!);
    }
    remaining = stillRemaining;
    if (trips.length > 25) break; 
  }
  return trips;
}

function findPhysicalSpot(placed: PlacedItem[], item: JBIItem, trailer: TrailerConfig): PlacedItem | null {
    const xStep = 100;
    const totalLen = trailer.lowerLength + trailer.upperLength;
    
    const yCenter = (trailer.totalWidth - item.width) / 2;
    // ПП/ПБ (1200мм) ставим либо слева (0), либо справа (1200). Центр - для широких или одиночек.
    const yOptions = item.width <= 1200 ? [0, 1200, yCenter] : [yCenter];

    let bestSpot: PlacedItem | null = null;
    let minScore = Infinity;

    // Сначала ищем место на полу (z=0), чтобы распределить груз по всей площади
    for (let pass = 0; pass < 2; pass++) {
        for (let x = 0; x <= totalLen - item.length; x += xStep) {
            const isUpper = x >= trailer.lowerLength;
            const isSpanning = x < trailer.lowerLength && (x + item.length) > trailer.lowerLength;
            if (isSpanning) continue;

            let hLimit = isUpper ? trailer.upperMaxHeight : trailer.lowerMaxHeight;
            if (item.code === "ПШЛ-1" && !isUpper) hLimit = 3000;

            for (const y of yOptions) {
                if (y < 0 || y + item.width > trailer.totalWidth) continue;

                let z = 0;
                const colliding = placed.filter(p => 
                    p.x < x + item.length && p.x + p.length > x &&
                    p.y < y + item.width && p.y + p.width > y
                );

                if (colliding.some(p => p.item.code === "ПШЛ-1")) continue;
                
                const isUnderStairs = colliding.some(p => p.item.code === "ЛМ");
                if (isUnderStairs && item.code !== "ЛМ") continue;

                colliding.forEach(p => z = Math.max(z, p.z + p.height));

                if (pass === 0 && z > 0) continue;

                if (z + item.height <= hLimit) {
                    const isHeavy = item.code === "ПТ" || item.code === "ПШЛ-1";
                    if (isHeavy && z > 0) {
                        const isOnlyHeavyUnder = colliding.every(p => p.item.code === "ПТ");
                        if (!isOnlyHeavyUnder) continue;
                    }

                    // Оценка позиции
                    const itemCgX = x + item.length / 2;
                    const cgDist = Math.abs(itemCgX - trailer.idealCGFromRear);
                    const sidePenalty = Math.abs(y + item.width / 2 - trailer.totalWidth / 2) * 0.1;
                    const heightPenalty = z * 5; // Сильный штраф за ярусы, чтобы занять весь пол

                    // Бонус за "Sequencing" (ПП + ПБ в одну линию)
                    const isTouchingExisting = placed.some(p => 
                        p.z === z && p.y === y && 
                        (Math.abs(p.x + p.length - x) < 5 || Math.abs(x + item.length - p.x) < 5)
                    );
                    const sequenceBonus = (isTouchingExisting && pass === 0) ? -800 : 0;

                    const currentScore = cgDist + sidePenalty + heightPenalty + sequenceBonus;

                    if (currentScore < minScore) {
                        minScore = currentScore;
                        bestSpot = { item, x, y, z, width: item.width, length: item.length, height: item.height };
                    }
                }
            }
        }
        if (bestSpot) break;
    }
    return bestSpot;
}

function calculateScore(trips: Trip[], trailer: TrailerConfig): number {
  // Главная цель - меньше рейсов
  const tripPenalty = trips.length * 10000000;
  // Штраф за свободный вес
  const weightPenalty = trips.reduce((sum, t) => sum + (trailer.maxWeight - t.totalWeight), 0);
  // Штраф за ЦТ (центр тяжести)
  const cgPenalty = trips.reduce((sum, t) => sum + Math.abs(t.cgMismatch), 0) * 100;
  
  return tripPenalty + weightPenalty + cgPenalty;
}

function createTrip(id: number, items: PlacedItem[], trailer: TrailerConfig): Trip {
  const totalWeight = items.reduce((sum, p) => sum + p.item.weight, 0);
  const totalMoment = items.reduce((sum, p) => sum + p.item.weight * (p.x + p.length / 2), 0);
  const cgXFromRear = totalWeight > 0 ? totalMoment / totalWeight : 0;
  const cgMismatch = cgXFromRear - trailer.idealCGFromRear;
  return { id, items, totalWeight, cgXFromRear, cgMismatch };
}

function shuffle<T>(array: T[]): T[] {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}
