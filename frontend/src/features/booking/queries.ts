import { useQuery } from "@tanstack/react-query";
import { listBookings } from "./api";
import type { BookingListQuery } from "./types";

// Misma forma jerárquica que el resto de los módulos. Sin detail: hoy nada
// pide una reserva suelta (GET /bookings/:id existe, pero ninguna pantalla lo
// consume todavía).
export const bookingKeys = {
  all: ["bookings"] as const,
  lists: () => [...bookingKeys.all, "list"] as const,
  list: (query: BookingListQuery) => [...bookingKeys.lists(), query] as const,
};

// options.enabled: para no pedir antes de tener un dato (el "Hoy" del inicio
// espera la zona de la sede para armar el día).
export function useBookings(query: BookingListQuery, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: bookingKeys.list(query),
    queryFn: ({ signal }) => listBookings(query, signal),
    enabled: options?.enabled ?? true,
  });
}
