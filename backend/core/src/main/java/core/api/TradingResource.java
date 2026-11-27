package core.api;

import core.order_matching.OrderMatcher;
import core.portfolio_tracking.PortfolioManager;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.inject.Inject;
import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;
import org.eclipse.microprofile.openapi.annotations.Operation;
import org.eclipse.microprofile.openapi.annotations.media.Content;
import org.eclipse.microprofile.openapi.annotations.media.Schema;
import org.eclipse.microprofile.openapi.annotations.parameters.RequestBody;
import org.eclipse.microprofile.openapi.annotations.responses.APIResponse;
import org.eclipse.microprofile.openapi.annotations.responses.APIResponses;
import org.eclipse.microprofile.openapi.annotations.tags.Tag;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.logging.Logger;

/**
 * Trading gateway used by the Deno edge dashboard to place trades.
 *
 * <p>Pipeline: validate the ticket, resolve the live price, fill market orders against the synthetic
 * liquidity provider (or hand limit orders to {@link OrderMatcher}), then book the fill to
 * {@link PortfolioManager} so the dashboard shows the resulting position and equity.</p>
 *
 * <p>Market and marketable limit orders book immediately. Limit orders that do not cross the market
 * rest on the matching engine book and are booked as soon as the engine reports a match.</p>
 */
@ApplicationScoped
@Path("/v1/trading/orders")
@Tag(name = "Trading", description = "Trade placement, matching and portfolio booking for the edge dashboard.")
public class TradingResource {

    private static final Logger logger = Logger.getLogger(TradingResource.class.getName());
    private static final String DEFAULT_ACCOUNT = "default";
    private static final int MAX_TRACKED_ORDERS = 50;
    private static final double EPSILON = 0.0000001d;

    @Inject
    MarketResource marketResource;

    @Inject
    PortfolioManager portfolioManager;

    @Inject
    OrderMatcher orderMatcher;

    private final Map<String, OrderView> ordersById = new ConcurrentHashMap<>();
    private final Deque<String> orderSequence = new ConcurrentLinkedDeque<>();

    @POST
    @Consumes(MediaType.APPLICATION_JSON)
    @Produces(MediaType.APPLICATION_JSON)
    @Operation(summary = "Place a trade",
            description = "Validates the ticket, fills market orders at the live price, rests limit orders on the "
                    + "matching engine and books the resulting fill to the portfolio.")
    @APIResponses({
            @APIResponse(responseCode = "201", description = "Order accepted.",
                    content = @Content(schema = @Schema(implementation = OrderView.class))),
            @APIResponse(responseCode = "400", description = "Order rejected.",
                    content = @Content(schema = @Schema(implementation = OrderView.class)))
    })
    public Response placeOrder(
            @RequestBody(required = true, description = "Trade ticket",
                    content = @Content(schema = @Schema(implementation = OrderRequest.class)))
            OrderRequest request) {

        if (request == null) {
            return rejected(null, "Order request is required.");
        }

        String instrument = request.instrument == null ? "" : request.instrument.trim();
        String type = normalize(request.type);
        String direction = normalize(request.direction);
        double quantity = request.quantity;
        double limitPrice = request.price == null ? 0d : request.price;

        String validationMessage = validate(instrument, type, direction, quantity, limitPrice);
        if (validationMessage != null) {
            return rejected(instrument, validationMessage);
        }

        String symbol = canonicalSymbol(instrument);
        double marketPrice = marketPrice(symbol);
        if (marketPrice <= 0d) {
            return rejected(instrument, "No market price is available for " + instrument + ".");
        }

        OrderView view = new OrderView();
        view.orderId = UUID.randomUUID().toString();
        view.timestamp = Instant.now().toString();
        view.instrument = instrument;
        view.symbol = symbol;
        view.direction = direction;
        view.type = type;
        view.quantity = round(quantity);

        if ("MARKET".equals(type)) {
            view.status = "EXECUTED";
            view.message = "Market order filled at " + round(marketPrice) + " by the liquidity provider.";
            bookFill(view, quantity, marketPrice);
        } else if (crossesMarket(direction, limitPrice, marketPrice)) {
            view.status = "EXECUTED";
            view.message = "Limit order crossed the market and filled at " + round(limitPrice) + ".";
            bookFill(view, quantity, limitPrice);
        } else {
            OrderMatcher.MatchResult match = submitToEngine(view.orderId, symbol, direction, limitPrice, quantity);
            if (match == null) {
                return rejected(instrument, "The matching engine did not return a result for this order.");
            }
            view.status = "PENDING";
            view.message = match.getMessage();
        }

        track(view);
        reconcileEngineFills();

        logger.info("Trade accepted -> " + direction + " " + quantity + " " + instrument
                + " [" + type + "] status=" + view.status + " orderId=" + view.orderId);

        return Response.status(Response.Status.CREATED).entity(view).build();
    }

    @GET
    @Produces(MediaType.APPLICATION_JSON)
    @Operation(summary = "List recently placed trades",
            description = "Returns the most recent tickets placed through this gateway, newest first.")
    @APIResponse(responseCode = "200", description = "Recent orders returned.",
            content = @Content(schema = @Schema(implementation = OrderView.class)))
    public Response listOrders() {
        List<OrderView> views = new ArrayList<>(ordersById.values());
        views.sort(Comparator.comparing((OrderView view) -> view.timestamp).reversed());
        return Response.ok(views).build();
    }

    /**
     * Books whatever the matching engine reports as matched for orders placed through this gateway.
     * The engine keeps a match result per order id, so the sweep is idempotent: only the difference
     * between the engine's matched quantity and what has already been booked is applied.
     */
    private void reconcileEngineFills() {
        for (OrderView view : ordersById.values()) {
            if (!"LIMIT".equals(view.type)) {
                continue;
            }
            OrderMatcher.MatchResult match = engineStatus(view.orderId);
            if (match == null) {
                continue;
            }
            double delta = match.getMatchedQuantity() - view.filledQuantity;
            if (delta <= EPSILON) {
                continue;
            }
            bookFill(view, delta, match.getAverageMatchedPrice());
            view.status = match.getRemainingQuantity() > EPSILON ? "PARTIAL" : "EXECUTED";
            view.message = match.getMessage();
        }
    }

    private void bookFill(OrderView view, double fillQuantity, double fillPrice) {
        if (fillQuantity <= 0d) {
            return;
        }

        view.filledQuantity = round(view.filledQuantity + fillQuantity);
        if (fillPrice > 0d) {
            view.fillPrice = round(fillPrice);
        }

        PortfolioManager.PortfolioUpdateRequest update = new PortfolioManager.PortfolioUpdateRequest();
        update.setAccountId(DEFAULT_ACCOUNT);
        update.setSymbol(view.symbol);
        update.setSide(view.direction);
        update.setQuantity(fillQuantity);
        update.setPrice(fillPrice);
        update.setCashAdjustment(0d);

        Response response = portfolioManager.updatePortfolio(update);
        if (response.getStatus() >= 400) {
            logger.warning("Portfolio booking failed for order " + view.orderId + ": " + response.getEntity());
            view.bookingError = "Portfolio booking failed: " + response.getEntity();
            return;
        }

        if (response.getEntity() instanceof PortfolioManager.PortfolioSnapshot snapshot) {
            view.cashBalance = snapshot.getCashBalance();
            view.positionQuantity = snapshot.getPositions() == null
                    ? 0d
                    : snapshot.getPositions().getOrDefault(view.symbol, 0d);
        }
    }

    private OrderMatcher.MatchResult submitToEngine(String orderId, String symbol, String direction, double price,
                                                    double quantity) {
        OrderMatcher.OrderRequest engineRequest = new OrderMatcher.OrderRequest();
        engineRequest.setOrderId(orderId);
        engineRequest.setSymbol(symbol);
        engineRequest.setSide(direction);
        engineRequest.setOrderType("LIMIT");
        engineRequest.setPrice(price);
        engineRequest.setQuantity(quantity);
        return entityOf(orderMatcher.submitOrder(engineRequest));
    }

    private OrderMatcher.MatchResult engineStatus(String orderId) {
        return entityOf(orderMatcher.getMatchStatus(orderId));
    }

    private OrderMatcher.MatchResult entityOf(Response response) {
        return response == null || !(response.getEntity() instanceof OrderMatcher.MatchResult match) ? null : match;
    }

    private boolean crossesMarket(String direction, double limitPrice, double marketPrice) {
        return "BUY".equals(direction) ? limitPrice >= marketPrice : limitPrice <= marketPrice;
    }

    private double marketPrice(String symbol) {
        List<MarketResource.PriceSnapshot> prices = marketResource.getPrices(displaySymbol(symbol));
        if (prices == null || prices.isEmpty()) {
            return 0d;
        }
        return prices.get(0).currentPrice;
    }

    private String validate(String instrument, String type, String direction, double quantity, double limitPrice) {
        if (isBlank(instrument)) {
            return "instrument is required.";
        }
        if (!"MARKET".equals(type) && !"LIMIT".equals(type) && !"STOP".equals(type)) {
            return "type must be MARKET, LIMIT or STOP.";
        }
        if ("STOP".equals(type)) {
            return "STOP orders are not supported by the matching engine yet - submit a MARKET or LIMIT order.";
        }
        if (!"BUY".equals(direction) && !"SELL".equals(direction)) {
            return "direction must be BUY or SELL.";
        }
        if (quantity <= 0d) {
            return "quantity must be greater than zero.";
        }
        if ("LIMIT".equals(type) && limitPrice <= 0d) {
            return "price is required for LIMIT orders.";
        }
        return null;
    }

    private Response rejected(String instrument, String message) {
        OrderView view = new OrderView();
        view.timestamp = Instant.now().toString();
        view.instrument = instrument;
        view.symbol = isBlank(instrument) ? null : canonicalSymbol(instrument);
        view.status = "REJECTED";
        view.message = message;
        logger.warning("Trade rejected: " + message);
        return Response.status(Response.Status.BAD_REQUEST).entity(view).build();
    }

    private void track(OrderView view) {
        ordersById.put(view.orderId, view);
        orderSequence.addLast(view.orderId);
        while (orderSequence.size() > MAX_TRACKED_ORDERS) {
            String evicted = orderSequence.pollFirst();
            if (evicted != null) {
                ordersById.remove(evicted);
            }
        }
    }

    private String canonicalSymbol(String instrument) {
        return instrument.replaceAll("[^A-Za-z0-9]", "").toUpperCase();
    }

    private String displaySymbol(String symbol) {
        return symbol.length() == 6 ? symbol.substring(0, 3) + "/" + symbol.substring(3) : symbol;
    }

    private String normalize(String value) {
        return value == null ? "" : value.trim().toUpperCase();
    }

    private boolean isBlank(String value) {
        return value == null || value.trim().isEmpty();
    }

    private double round(double value) {
        return Math.round(value * 100_000.0d) / 100_000.0d;
    }

    @Schema(name = "TradeOrderRequest", description = "Trade ticket submitted from the edge dashboard.")
    public static class OrderRequest {
        public String type;       // "MARKET" | "LIMIT" | "STOP"
        public String direction;  // "BUY" | "SELL"
        public double quantity;
        public String instrument;
        public Double price;      // Optional for MARKET
    }

    @Schema(name = "TradeOrderResult", description = "Outcome of a submitted trade ticket, including booking details.")
    public static class OrderView {
        public String orderId;
        public String timestamp;
        public String instrument;
        public String symbol;
        public String direction;
        public String type;
        public double quantity;
        public double filledQuantity;
        public String status;     // "PENDING" | "EXECUTED" | "PARTIAL" | "REJECTED"
        public double fillPrice;
        public double cashBalance;
        public double positionQuantity;
        public String message;
        public String bookingError;
    }





}
