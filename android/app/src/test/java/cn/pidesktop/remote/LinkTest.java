package cn.pidesktop.remote;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.*;

public class LinkTest {
    private final Link link = new Link();
    private final List<String> sent = new ArrayList<>();

    @Test public void keepsThePageUsableAndSendsOnceAfterRecovery() {
        link.connected();
        assertTrue(link.interrupted());
        assertTrue(link.usable());
        assertFalse(link.online());
        link.defer(() -> sent.add("prompt"));
        assertTrue(link.interrupted());
        link.connected();
        assertTrue(sent.isEmpty());
        link.settle();
        link.settle();
        assertEquals(List.of("prompt"), sent);
        assertFalse(link.recovering());
    }

    @Test public void showsAFirstConnectionAndAnOfflineComputer() {
        assertFalse(link.interrupted());
        link.connected();
        link.interrupted();
        link.defer(() -> sent.add(link.usable() ? "sent" : "failed"));
        link.lost();
        assertEquals(List.of("failed"), sent);
        assertFalse(link.interrupted());
    }

    @Test public void neverSendsToAnotherComputer() {
        link.connected();
        link.verify();
        link.defer(() -> sent.add("wrong host"));
        link.reset();
        link.connected();
        link.settle();
        assertTrue(sent.isEmpty());
    }
}
