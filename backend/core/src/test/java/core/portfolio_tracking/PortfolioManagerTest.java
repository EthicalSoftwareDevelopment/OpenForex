package core.portfolio_tracking;

import org.junit.jupiter.api.Test;

import jakarta.ws.rs.core.Response;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Unit tests for PortfolioManager.
 */
public class PortfolioManagerTest {
    @Test
    void updatesPortfolioAndReturnsSnapshot() {
        PortfolioManager manager = new PortfolioManager();
        PortfolioManager.PortfolioUpdateRequest request = new PortfolioManager.PortfolioUpdateRequest();
        request.setAccountId("acct-1");
        request.setCashAdjustment(5_000d);
        request.setSymbol("EURUSD");
        request.setSide("BUY");
        request.setQuantity(10_000d);
        request.setPrice(1.1d);

        Response updateResponse = manager.updatePortfolio(request);
        PortfolioManager.PortfolioSnapshot snapshot = (PortfolioManager.PortfolioSnapshot) updateResponse.getEntity();

        assertEquals(200, updateResponse.getStatus());
        assertEquals("acct-1", snapshot.getAccountId());
        assertEquals(10_000d, snapshot.getPositions().get("EURUSD"));
        // Demo accounts open with 25,000 cash, then +5,000 adjustment and -11,000 notional for the buy.
        assertEquals(19_000d, snapshot.getCashBalance());

        Response getResponse = manager.getPortfolio("acct-1");
        PortfolioManager.PortfolioSnapshot loaded = (PortfolioManager.PortfolioSnapshot) getResponse.getEntity();
        assertEquals(200, getResponse.getStatus());
        assertEquals(11_000d, loaded.getGrossExposure());
    }

    @Test
    void opensAccountsWithAFundedBalance() {
        PortfolioManager manager = new PortfolioManager();
        PortfolioManager.PortfolioSnapshot snapshot =
                (PortfolioManager.PortfolioSnapshot) manager.getPortfolio("acct-fresh").getEntity();

        assertEquals(25_000d, snapshot.getCashBalance());
        assertTrue(snapshot.getPositions().isEmpty());
        assertEquals("Portfolio is flat.", snapshot.getMessage());
    }

    @Test
    void rejectsEmptyPortfolioUpdate() {
        PortfolioManager manager = new PortfolioManager();
        PortfolioManager.PortfolioUpdateRequest request = new PortfolioManager.PortfolioUpdateRequest();
        request.setAccountId("acct-2");

        Response response = manager.updatePortfolio(request);
        PortfolioManager.PortfolioSnapshot snapshot = (PortfolioManager.PortfolioSnapshot) response.getEntity();

        assertEquals(400, response.getStatus());
        assertEquals("Either a trade or a cashAdjustment must be provided.", snapshot.getMessage());
    }
}

