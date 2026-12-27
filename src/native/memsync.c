/**
 * KatheryneQQ memsync addon — version-independent poke whitelist patch.
 *
 * NodeIKernelMSFService.sendMsfRequest gates its cmd argument against two
 * static { const char *ptr, size_t len } whitelists inside wrapper.node's
 * PT_GNU_RELRO region (see docs/poke.md: "sendMsfRequest cmd:{} need add to
 * cmd list call ulinzeng."). The poke command (OidbSvcTrpcTcp.0xED3_1) is not
 * whitelisted, so the kernel drops the request silently.
 *
 * This addon locates the whitelist dynamically at runtime (no hardcoded RVAs,
 * works across QQ 3.2.35 / 3.2.36 / future builds):
 *   1. inspect wrapper.node's PT_LOAD and PT_GNU_RELRO segments via
 *      dl_iterate_phdr;
 *   2. locate the literal "QQClubComm.getNewFlag\0" in wrapper.node's read-only
 *      data segment;
 *   3. scan PT_GNU_RELRO for the 8-byte-aligned { ptr == str_addr, len == 21 }
 *      table entry;
 *   4. temporarily mprotect the slot page(s) RW, repoint that unused entry to
 *      the caller-supplied cmd string, and immediately restore PROT_READ.
 *
 * Reversible via `restore`.
 */
#define _GNU_SOURCE
#define NAPI_VERSION 8
#include <node_api.h>
#include <dlfcn.h>
#include <elf.h>
#include <link.h>
#include <string.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/mman.h>
#include <unistd.h>

#define TARGET_CMD "QQClubComm.getNewFlag"
#define TARGET_CMD_LEN 21UL
#define MAX_SEGS 16

struct seg_range {
    uintptr_t start;
    uintptr_t end;
    uint32_t flags;
};

struct wrapper_info {
    uintptr_t base;
    struct seg_range loads[MAX_SEGS];
    int load_count;
    uintptr_t relro_start;
    uintptr_t relro_end;
};

static char g_cmd_buf[128];
static void *g_orig_ptr;
static uint64_t g_orig_len;
static void **g_slot_ptr;    /* address of the pointer slot we repointed */
static uint64_t *g_len_slot; /* address of the length slot */

static int probe_wrapper(struct dl_phdr_info *info, size_t size, void *data)
{
    (void)size;
    struct wrapper_info *wi = (struct wrapper_info *)data;
    if (!info->dlpi_name || !strstr(info->dlpi_name, "wrapper.node")) {
        return 0;
    }
    wi->base = (uintptr_t)info->dlpi_addr;
    wi->load_count = 0;
    wi->relro_start = 0;
    wi->relro_end = 0;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *ph = &info->dlpi_phdr[i];
        if (ph->p_type == PT_LOAD && wi->load_count < MAX_SEGS) {
            struct seg_range *s = &wi->loads[wi->load_count++];
            s->start = wi->base + (uintptr_t)ph->p_vaddr;
            s->end = s->start + (uintptr_t)ph->p_filesz;
            s->flags = ph->p_flags;
        } else if (ph->p_type == PT_GNU_RELRO) {
            wi->relro_start = wi->base + (uintptr_t)ph->p_vaddr;
            wi->relro_end = wi->relro_start + (uintptr_t)ph->p_memsz;
        }
    }
    return 1;
}

static int addr_in_ro_load(const struct wrapper_info *wi, uintptr_t addr, size_t len)
{
    for (int i = 0; i < wi->load_count; i++) {
        const struct seg_range *s = &wi->loads[i];
        if ((s->flags & PF_R) && !(s->flags & PF_X) && addr >= s->start && addr + len <= s->end) {
            return 1;
        }
    }
    return 0;
}

static uintptr_t find_whitelist_slot(const struct wrapper_info *wi)
{
    /* 1. Collect all occurrences of TARGET_CMD\0 in readable non-exec segments. */
    uintptr_t str_addrs[8];
    int str_count = 0;
    for (int i = 0; i < wi->load_count && str_count < 8; i++) {
        const struct seg_range *s = &wi->loads[i];
        if (!(s->flags & PF_R) || (s->flags & PF_X)) continue;
        const char *p = (const char *)s->start;
        size_t rem = (size_t)(s->end - s->start);
        while (rem >= TARGET_CMD_LEN + 1 && str_count < 8) {
            const void *hit = memmem(p, rem, TARGET_CMD, TARGET_CMD_LEN + 1);
            if (!hit) break;
            str_addrs[str_count++] = (uintptr_t)hit;
            uintptr_t next = (uintptr_t)hit + 1;
            rem = (size_t)(s->end - next);
            p = (const char *)next;
        }
    }
    if (str_count == 0) return 0;

    /* 2. Scan PT_GNU_RELRO (fallback: writable/data PT_LOADs) for {ptr, len}. */
    struct seg_range scan[MAX_SEGS];
    int scan_count = 0;
    if (wi->relro_start && wi->relro_end > wi->relro_start + 16) {
        scan[0].start = (wi->relro_start + 7) & ~(uintptr_t)7;
        scan[0].end = wi->relro_end;
        scan[0].flags = PF_R;
        scan_count = 1;
    } else {
        for (int i = 0; i < wi->load_count && scan_count < MAX_SEGS; i++) {
            const struct seg_range *s = &wi->loads[i];
            if ((s->flags & PF_R) && (s->flags & PF_W)) {
                scan[scan_count++] = *s;
            }
        }
    }

    uintptr_t fallback_hit = 0;
    for (int i = 0; i < scan_count; i++) {
        uintptr_t start = (scan[i].start + 7) & ~(uintptr_t)7;
        uintptr_t end = scan[i].end;
        for (uintptr_t p = start; p + 16 <= end; p += 8) {
            uint64_t ptr_val = *(const uint64_t *)p;
            uint64_t len_val = *(const uint64_t *)(p + 8);
            if (len_val != TARGET_CMD_LEN) continue;
            int matched = 0;
            for (int k = 0; k < str_count; k++) {
                if (ptr_val == (uint64_t)str_addrs[k]) { matched = 1; break; }
            }
            if (!matched) continue;
            if (!fallback_hit) fallback_hit = p;
            /* Confirm adjacent entry also looks like a {const char*, len} cmd entry. */
            if (p + 32 <= end) {
                uint64_t next_ptr = *(const uint64_t *)(p + 16);
                uint64_t next_len = *(const uint64_t *)(p + 24);
                if (next_len >= 4 && next_len <= 128 && addr_in_ro_load(wi, (uintptr_t)next_ptr, (size_t)next_len)) {
                    return p;
                }
            }
        }
    }
    return fallback_hit;
}

static int mprotect_range(uintptr_t addr, size_t len, int prot)
{
    long ps = sysconf(_SC_PAGESIZE);
    uintptr_t start = addr & ~((uintptr_t)ps - 1);
    uintptr_t end = (addr + len + (uintptr_t)ps - 1) & ~((uintptr_t)ps - 1);
    return mprotect((void *)start, (size_t)(end - start), prot);
}

static napi_value Patch(napi_env env, napi_callback_info cbinfo)
{
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, cbinfo, &argc, argv, NULL, NULL);

    char cmd[128] = {0};
    size_t len = 0;
    if (argc >= 1) {
        napi_get_value_string_utf8(env, argv[0], cmd, sizeof(cmd) - 1, &len);
    }

    napi_value result;
    struct wrapper_info wi;
    memset(&wi, 0, sizeof(wi));
    dl_iterate_phdr(probe_wrapper, &wi);
    if (!wi.base) {
        napi_create_string_utf8(env, "wrapper.node not loaded", NAPI_AUTO_LENGTH, &result);
        return result;
    }

    uintptr_t slot_addr = g_slot_ptr ? (uintptr_t)g_slot_ptr : find_whitelist_slot(&wi);
    if (!slot_addr) {
        napi_create_string_utf8(env, "whitelist slot not found in wrapper.node", NAPI_AUTO_LENGTH, &result);
        return result;
    }

    if (mprotect_range(slot_addr, 16, PROT_READ | PROT_WRITE) != 0) {
        napi_create_string_utf8(env, "mprotect failed", NAPI_AUTO_LENGTH, &result);
        return result;
    }

    void **slot = (void **)slot_addr;
    uint64_t *lslot = (uint64_t *)(slot_addr + 8);
    if (!g_slot_ptr) { /* first patch: remember originals */
        g_orig_ptr = *slot;
        g_orig_len = *lslot;
        g_slot_ptr = slot;
        g_len_slot = lslot;
    }
    snprintf(g_cmd_buf, sizeof(g_cmd_buf), "%s", cmd);
    *slot = g_cmd_buf;
    *lslot = (uint64_t)strlen(g_cmd_buf);

    /* Restore the original RELRO protection (r--) so the page does not stand
     * out as rw-p in /proc/self/maps. */
    mprotect_range(slot_addr, 16, PROT_READ);

    char msg[224];
    snprintf(msg, sizeof(msg), "patched: base=0x%lx rva=0x%lx slot=%p cmd=%s",
             (unsigned long)wi.base, (unsigned long)(slot_addr - wi.base), (void *)slot, g_cmd_buf);
    napi_create_string_utf8(env, msg, NAPI_AUTO_LENGTH, &result);
    return result;
}

static napi_value Restore(napi_env env, napi_callback_info cbinfo)
{
    (void)cbinfo;
    napi_value result;
    if (g_slot_ptr) {
        uintptr_t slot_addr = (uintptr_t)g_slot_ptr;
        if (mprotect_range(slot_addr, 16, PROT_READ | PROT_WRITE) == 0) {
            *g_slot_ptr = g_orig_ptr;
            *g_len_slot = g_orig_len;
            mprotect_range(slot_addr, 16, PROT_READ);
        }
        napi_create_string_utf8(env, "restored", NAPI_AUTO_LENGTH, &result);
    } else {
        napi_create_string_utf8(env, "nothing to restore", NAPI_AUTO_LENGTH, &result);
    }
    return result;
}

NAPI_MODULE_INIT()
{
    napi_value fn_patch, fn_restore;
    if (napi_create_function(env, "patch", NAPI_AUTO_LENGTH, Patch, NULL, &fn_patch) != napi_ok) return NULL;
    if (napi_create_function(env, "restore", NAPI_AUTO_LENGTH, Restore, NULL, &fn_restore) != napi_ok) return NULL;
    if (napi_set_named_property(env, exports, "patch", fn_patch) != napi_ok) return NULL;
    if (napi_set_named_property(env, exports, "restore", fn_restore) != napi_ok) return NULL;
    return exports;
}
