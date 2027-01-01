package cn.pidesktop.remote;

import org.json.JSONObject;
import org.junit.Test;
import java.io.*;
import java.util.Arrays;
import static org.junit.Assert.*;
import static cn.pidesktop.remote.Wire.obj;

public class UpdateTest {
    private JSONObject manifest() {
        return obj("packageName","cn.pidesktop.remote","versionCode",7,"versionName","1.0.6",
                "size",3,"minSdk",26,"sha256","ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
    @Test public void newerAndInstallableOnly() throws Exception {
        UpdateFeed release=UpdateFeed.parse(manifest().toString());
        assertTrue(release.newer(6,26));
        assertFalse(release.newer(7,34));
        assertFalse(release.newer(8,34));
        assertFalse(release.newer(6,25));
        for (Object[] entry : new Object[][]{{"versionName","../a.apk"},{"versionCode","7"},{"size",-1},{"size",330000000},
                {"minSdk",0},{"packageName","bad"},{"sha256","abc"},{"versionCode",5.5},{"versionCode",Long.MAX_VALUE}})
            assertThrows(Exception.class, () -> UpdateFeed.parse(manifest().put((String)entry[0],entry[1]).toString()));
    }

    @Test public void validatesWhileStreaming() throws Exception {
        UpdateFeed release=UpdateFeed.parse(manifest().toString());
        ByteArrayOutputStream out=new ByteArrayOutputStream();
        release.verify(new ByteArrayInputStream("abc".getBytes()),out);
        assertArrayEquals("abc".getBytes(),out.toByteArray());
        for(String value:new String[]{"abd","ab","abcd",""})
            assertThrows(IOException.class, () -> release.verify(new ByteArrayInputStream(value.getBytes()),null));
        assertThrows(IOException.class, () -> UpdateFeed.copy(new ByteArrayInputStream(new byte[16385]),out,16384,null));
    }

    @Test public void speedAndFilesHaveSafeOldHostFallbacks() {
        Conversation c=new Conversation(obj("file","a"));
        JSONObject state=obj("model",obj("provider","codex-app-server","fastAvailable",true),"fastMode",true);
        c.snapshot(obj("fileUploads",true,"bundle",obj("state",state)));
        assertTrue(c.fastMode);
        assertTrue(c.fileUploads);
        c.enqueue(obj("type","fast_mode","enabled",false));
        assertFalse(c.fastMode);
        c.snapshot(obj("bundle",obj("state",obj())));
        assertFalse(c.fileUploads);
        assertFalse(c.fastMode);
        String file="\n\n我附加了以下文件（可用工具直接读取）：\n- \"C:\\app\\remote-attachments\\6562f5f7-f673-42ca-bffd-f768780c3001\\1-报价单.xlsx\"";
        assertEquals(Arrays.asList("报价单.xlsx"), Conversation.uploadedFiles("test"+file));
        assertTrue(Conversation.uploadedFiles("test"+file+" and more").isEmpty());
        assertTrue(Conversation.uploadedFiles("test"+file.replace("remote-attachments","other")).isEmpty());
    }
}
