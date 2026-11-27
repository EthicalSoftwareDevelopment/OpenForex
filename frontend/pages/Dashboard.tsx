import React, { useEffect, useState } from "react";
import { useDispatch } from "react-redux";
import { hydratePortfolio } from "../store/slices/portfolioSlice.ts";
import { hydrateTrading } from "../store/slices/tradingSlice.ts";
import { hydrateCompliance } from "../store/slices/complianceSlice.ts";
import { fetchDashboardStateFromEdge } from "../services/dashboardData.ts";
import { MainLayout } from "../components/Layout/MainLayout.tsx";
import { KpiCards } from "../components/Dashboard/KpiCards.tsx";
import { PositionsGrid } from "../components/Dashboard/PositionsGrid.tsx";
import { TradingChartStub } from "../components/Dashboard/TradingChart.tsx";
import { QuickTradePanel } from "../components/Dashboard/QuickTradePanel.tsx";
import { Box, Typography } from "@mui/material";

export const DashboardPage: React.FC = () => {
  const dispatch = useDispatch();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    fetchDashboardStateFromEdge()
      .then((state) => {
        if (state && mounted) {
          dispatch(hydratePortfolio(state.portfolio));
          dispatch(hydrateTrading(state.trading));
          dispatch(hydrateCompliance(state.compliance));
          setError(null);
        } else if (mounted) {
          setError("Failed to load dashboard state from edge endpoint.");
        }
      })
      .catch(() => {
        if (mounted) setError("Failed to load dashboard state from edge endpoint.");
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [dispatch]);

  if (loading) {
    return <MainLayout><Box sx={{ p: 5 }}><Typography>Loading dashboard...</Typography></Box></MainLayout>;
  }
  if (error) {
    return <MainLayout><Box sx={{ p: 5 }}><Typography color="error">{error}</Typography></Box></MainLayout>;
  }

  return (
    <MainLayout>
      <Box sx={{ pb: 5 }}>
        <Typography variant="h4" fontWeight="bold" sx={{ mb: 4, mt: 2 }}>
          Trader Dashboard Overview
        </Typography>

        {/* Phase 3: Top Section */}
        <KpiCards />

        {/* Phase 3: Middle Section */}
        <TradingChartStub />

        {/* Trading execution form connecting to Java Middleware */}
        <QuickTradePanel />

        {/* Phase 3: Bottom Section */}
        <PositionsGrid />
      </Box>
    </MainLayout>
  );
};
