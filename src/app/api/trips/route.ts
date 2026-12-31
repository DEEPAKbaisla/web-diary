import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getClientIp } from "@/lib/client-ip";
import {
  tripCreateSchema,
  tripsQuerySchema,
  monthStart,
  monthEndExclusive,
  MONTH_PAGE_SIZE,
} from "@/lib/validations";
import {
  successResponse,
  validationError,
  internalError,
  errorResponse,
  forbidden,
  unauthorized,
} from "@/lib/errors";
import { isSameOriginRequest } from "@/lib/csrf";
import {
  MAX_BODY_BYTES,
  enforceTripRateLimit,
  parseDateOnly,
  scheduleBackupAfterTripChange,
  toTripDto,
} from "@/lib/trip-route";

export { maxDuration } from "@/lib/trip-route";

/** Every trip recorded on one day, newest first, plus that day's totals. */
async function buildDayReport(userId: string, date: string) {
  const where = { userId, tripDate: parseDateOnly(date) };

  const [trips, aggregate] = await Promise.all([
    prisma.trip.findMany({ where, orderBy: { createdAt: "desc" } }),
    prisma.trip.aggregate({ where, _count: true, _sum: { fare: true } }),
  ]);

  return {
    date,
    count: aggregate._count,
    totalFare: aggregate._sum.fare ?? 0,
    trips: trips.map(toTripDto),
  };
}

/**
 * One page of a month's trips, grouped by day, plus the month's totals.
 *
 * The month is matched with a half-open range on the date-only column
 * (`>= first day` and `< first day of the next month`) at UTC midnight, so the
 * filter never drifts with the server's timezone.
 *
 * Days are served newest first, `limit` at a time, and `cursor` is the date
 * of the last day of the previous page: the next page then holds only the
 * days *before* it. A day is fetched whole — a page boundary can never cut a
 * day in half — and the totals always cover the whole month, whichever page
 * is being sent.
 */
async function buildMonthlyReport(
  userId: string,
  month: string,
  cursor?: string,
  limit = MONTH_PAGE_SIZE,
) {
  const range = { gte: monthStart(month), lt: monthEndExclusive(month) };
  // The cursor only ever moves the upper bound *earlier*. A cursor outside
  // the month must not widen it: one past the end still returns the month's
  // first page, one before the start returns nothing.
  const cursorAt = cursor ? parseDateOnly(cursor) : null;
  const upperBound =
    cursorAt && cursorAt.getTime() < range.lt.getTime() ? cursorAt : range.lt;
  const pageWhere = {
    userId,
    tripDate: { gte: range.gte, lt: upperBound },
  };

  const [aggregate, dateRows] = await Promise.all([
    prisma.trip.aggregate({
      where: { userId, tripDate: range },
      _count: true,
      _sum: { fare: true, kharch: true },
    }),
    // One extra row tells us whether an older day exists beyond this page.
    prisma.trip.groupBy({
      by: ["tripDate"],
      where: pageWhere,
      orderBy: { tripDate: "desc" },
      take: limit + 1,
    }),
  ]);

  const hasMore = dateRows.length > limit;
  const pageDates = (hasMore ? dateRows.slice(0, limit) : dateRows).map(
    (row) => row.tripDate,
  );

  const trips = pageDates.length
    ? await prisma.trip.findMany({
        where: { userId, tripDate: { in: pageDates } },
        orderBy: [{ tripDate: "desc" }, { createdAt: "desc" }],
      })
    : [];

  const grouped = new Map<string, ReturnType<typeof toTripDto>[]>();
  for (const trip of trips) {
    const dto = toTripDto(trip);
    const bucket = grouped.get(dto.tripDate);
    if (bucket) {
      bucket.push(dto);
    } else {
      grouped.set(dto.tripDate, [dto]);
    }
  }

  const days = [...grouped.entries()].map(([date, dayTrips]) => ({
    date,
    count: dayTrips.length,
    totalFare: dayTrips.reduce((sum, trip) => sum + trip.fare, 0),
    trips: dayTrips,
  }));

  return {
    period: month,
    count: aggregate._count,
    totalFare: aggregate._sum.fare ?? 0,
    totalKharch: aggregate._sum.kharch ?? 0,
    days,
    // The cursor is the oldest day just sent, so the next page continues
    // exactly where this one stopped.
    nextCursor:
      hasMore && days.length > 0 ? days[days.length - 1].date : null,
    hasMore,
  };
}

export async function GET(request: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    return unauthorized();
  }

  const url = new URL(request.url);
  const parsed = tripsQuerySchema.safeParse({
    date: url.searchParams.get("date") ?? undefined,
    month: url.searchParams.get("month") ?? undefined,
    cursor: url.searchParams.get("cursor") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
  });
  if (!parsed.success) {
    return validationError("Date ya month parameter sahi nahi hai.");
  }

  const ip = await getClientIp();
  const limited = await enforceTripRateLimit(session.user.id, ip);
  if (limited) {
    return limited;
  }

  try {
    const { date, month, cursor, limit } = parsed.data;
    if (month) {
      return successResponse(
        await buildMonthlyReport(
          session.user.id,
          month,
          cursor,
          limit ?? MONTH_PAGE_SIZE,
        ),
      );
    }
    if (date) {
      return successResponse(await buildDayReport(session.user.id, date));
    }
    return validationError("Date ya month parameter sahi nahi hai.");
  } catch (error) {
    return internalError(error, "Failed to load trips");
  }
}

export async function POST(request: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    return unauthorized();
  }

  if (!isSameOriginRequest(request)) {
    return forbidden("Request origin allowed nahi hai.");
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (contentLength > MAX_BODY_BYTES) {
    return errorResponse(
      "VALIDATION_ERROR",
      "Request body bohot bada hai.",
      413,
    );
  }

  const ip = await getClientIp();
  const limited = await enforceTripRateLimit(session.user.id, ip);
  if (limited) {
    return limited;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return validationError("Request body sahi JSON nahi hai.");
  }

  const parsed = tripCreateSchema.safeParse(rawBody);
  if (!parsed.success) {
    return validationError(
      "Data sahi nahi hai.",
      parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    );
  }

  try {
    const created = await prisma.trip.create({
      data: {
        userId: session.user.id,
        tripDate: parseDateOnly(parsed.data.tripDate),
        fromLocation: parsed.data.fromLocation,
        toLocation: parsed.data.toLocation,
        fare: parsed.data.fare,
        kharch: parsed.data.kharch,
        customerName: parsed.data.customerName,
        customerPhone: parsed.data.customerPhone,
      },
    });

    scheduleBackupAfterTripChange();

    return successResponse(toTripDto(created), 201);
  } catch (error) {
    return internalError(error, "Failed to create trip");
  }
}
