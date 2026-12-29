import React from "react";
import { Box, Card, CardContent, Skeleton } from "@mui/material";

/** The workspace grid while it loads. */
export function WorkspaceCardsSkeleton() {
  return (
    <Box
      sx={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
        gap: 2.5,
      }}
    >
      {[0, 1, 2].map((i) => (
        <Card key={i} variant="outlined">
          <CardContent>
            <Skeleton width="60%" height={30} />
            <Skeleton width="35%" height={22} sx={{ mt: 1.5 }} />
          </CardContent>
        </Card>
      ))}
    </Box>
  );
}
