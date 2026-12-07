// Kartslalom Streckenplaner
// Copyright (c) Jens Polifka
// All rights reserved.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createApiToken, listApiTokens, revokeApiToken } from "../api/apiTokens";

const KEY = ["api_tokens"] as const;

export function useApiTokens(enabled: boolean) {
  return useQuery({ queryKey: KEY, queryFn: listApiTokens, enabled });
}

export function useCreateApiToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createApiToken,
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useRevokeApiToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: revokeApiToken,
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
