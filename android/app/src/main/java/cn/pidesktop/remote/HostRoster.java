package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;

/** Only change the active pairing on explicit selection. A legacy list used its first entry. */
abstract class HostRoster {
    final ArrayList<Wire.Host> hosts = new ArrayList<>();
    Wire.Host active;

    void restore(JSONArray list) throws Exception {
        for (int i = 0; i < list.length(); i++) {
            JSONObject entry = list.getJSONObject(i);
            Wire.Host host = new Wire.Host(entry, true);
            hosts.add(host);
            if (entry.optBoolean("active", i == 0)) active = host;
        }
    }

    JSONArray snapshot() throws Exception {
        JSONArray list = new JSONArray();
        for (Wire.Host host : hosts) list.put(host.saved().put("active", host == active));
        return list;
    }

    abstract void save() throws Exception;

    Wire.Host select(Wire.Host incoming) throws Exception {
        Wire.Host host = hosts.stream().filter(h -> h.samePairing(incoming)).findFirst().orElse(incoming);
        Wire.Host before = active;
        String original = host.original;
        boolean added = !hosts.contains(host);
        if (added) hosts.add(host);
        if (host.original.isEmpty()) host.original = incoming.original;
        active = host;
        try { save(); }
        catch (Exception failure) {
            if (added) hosts.remove(host);
            active = before;
            host.original = original;
            throw failure;
        }
        return host;
    }

    void edit(Wire.Host host, String name, String note) throws Exception {
        name = Wire.Host.clean(name, 48);
        if (!hosts.contains(host) || name.isEmpty()) throw new IllegalArgumentException();
        String oldName = host.name, oldNote = host.note;
        host.name = name;
        host.note = Wire.Host.clean(note, 120);
        try { save(); }
        catch (Exception failure) { host.name = oldName; host.note = oldNote; throw failure; }
    }

    void remove(Wire.Host host) throws Exception {
        int index = hosts.indexOf(host);
        if (index < 0) throw new IllegalArgumentException();
        Wire.Host before = active;
        hosts.remove(index);
        if (active == host) active = null;
        try { save(); }
        catch (Exception failure) { hosts.add(index, host); active = before; throw failure; }
    }
}
