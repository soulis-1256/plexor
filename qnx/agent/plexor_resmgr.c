/*
 * plexor_resmgr.c - QNX Neutrino 8.0 /dev/ota Resource Manager
 *
 * Attaches /dev/ota/status and /dev/ota/ctl directly to procnto's pathname
 * manager so QNX services and shells inspect live A/B state via standard POSIX
 * I/O (`cat /dev/ota/status`, `echo commit > /dev/ota/ctl`).
 */

#include <errno.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

struct plexor_ocb;
#define IOFUNC_OCB_T struct plexor_ocb

#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/resmgr.h>

#include "plexor_ota.h"
#include "plexor_resmgr.h"
#include "plexor_status.h"

#define PLEXOR_INODE_STATUS  1u
#define PLEXOR_INODE_CTL     2u
#define PLEXOR_STATUS_CAP    4096u

struct plexor_ocb {
    iofunc_ocb_t base;
    char        *snapshot;
    size_t       snap_len;
};

struct plexor_resmgr {
    dispatch_t        *dpp;
    dispatch_context_t *ctp;
    resmgr_connect_funcs_t connect_funcs;
    resmgr_io_funcs_t      io_funcs;
    iofunc_funcs_t         ocb_funcs;
    iofunc_mount_t         mount;
    iofunc_attr_t          attr_status;
    iofunc_attr_t          attr_ctl;
    int                    id_status;
    int                    id_ctl;
    pthread_t              thread;
    int                    thread_started;
    volatile int           stop;
};

static plexor_ota_ctx_t *g_resmgr_ota_ctx = NULL;

static struct plexor_ocb *plexor_ocb_calloc(resmgr_context_t *ctp, iofunc_attr_t *attr)
{
    (void)ctp;
    struct plexor_ocb *ocb = (struct plexor_ocb *)calloc(1, sizeof(*ocb));
    if (!ocb) return NULL;

    if (attr && attr->inode == PLEXOR_INODE_STATUS && g_resmgr_ota_ctx) {
        ocb->snapshot = (char *)malloc(PLEXOR_STATUS_CAP);
        if (!ocb->snapshot) {
            free(ocb);
            return NULL;
        }
        int len = plexor_status_format_json(ocb->snapshot, PLEXOR_STATUS_CAP, g_resmgr_ota_ctx);
        if (len < 0) {
            free(ocb->snapshot);
            free(ocb);
            return NULL;
        }
        ocb->snap_len = (size_t)len;
    }
    return ocb;
}

static void plexor_ocb_free(struct plexor_ocb *ocb)
{
    if (!ocb) return;
    free(ocb->snapshot);
    free(ocb);
}

static int plexor_io_read(resmgr_context_t *ctp, io_read_t *msg, void *raw_ocb)
{
    struct plexor_ocb *ocb = (struct plexor_ocb *)raw_ocb;
    int nonblock = 0;
    int status = iofunc_read_verify(ctp, msg, &ocb->base, &nonblock);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }
    if (ocb->base.attr->inode != PLEXOR_INODE_STATUS || !ocb->snapshot) {
        return EACCES;
    }

    size_t offset = (size_t)ocb->base.offset;
    if (offset >= ocb->snap_len) {
        _IO_SET_READ_NBYTES(ctp, 0);
        return _RESMGR_NPARTS(0);
    }

    size_t nleft = ocb->snap_len - offset;
    size_t nbytes = (msg->i.nbytes < nleft) ? (size_t)msg->i.nbytes : nleft;

    SETIOV(ctp->iov, ocb->snapshot + offset, nbytes);
    _IO_SET_READ_NBYTES(ctp, (int)nbytes);
    ocb->base.offset += (off_t)nbytes;
    if (nbytes > 0) {
        ocb->base.attr->flags |= IOFUNC_ATTR_ATIME;
    }
    return _RESMGR_NPARTS(1);
}

static int plexor_io_write(resmgr_context_t *ctp, io_write_t *msg, void *raw_ocb)
{
    struct plexor_ocb *ocb = (struct plexor_ocb *)raw_ocb;
    int nonblock = 0;
    int status = iofunc_write_verify(ctp, msg, &ocb->base, &nonblock);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }
    if (ocb->base.attr->inode != PLEXOR_INODE_CTL || !g_resmgr_ota_ctx) {
        return EACCES;
    }

    size_t nbytes = msg->i.nbytes;
    if (nbytes == 0) {
        _IO_SET_WRITE_NBYTES(ctp, 0);
        return _RESMGR_NPARTS(0);
    }
    if (nbytes >= 128u) {
        return EINVAL;
    }

    char cmd[128];
    ssize_t r = resmgr_msgget(ctp, cmd, nbytes, sizeof(msg->i));
    if (r < 0 || (size_t)r != nbytes) {
        return EIO;
    }
    cmd[nbytes] = '\0';

    /* Trim trailing whitespace/newlines */
    while (nbytes > 0 && (cmd[nbytes - 1] == '\n' || cmd[nbytes - 1] == '\r' ||
                          cmd[nbytes - 1] == ' '  || cmd[nbytes - 1] == '\t')) {
        cmd[--nbytes] = '\0';
    }

    if (strcmp(cmd, "commit") == 0) {
        if (plexor_ota_commit_running(g_resmgr_ota_ctx) != 0) {
            return errno ? errno : EIO;
        }
    } else if (strcmp(cmd, "pet") == 0) {
        if (plexor_ota_pet_wdt() != 0) {
            return errno ? errno : EIO;
        }
    } else if (strcmp(cmd, "reboot") == 0) {
        _IO_SET_WRITE_NBYTES(ctp, (int)msg->i.nbytes);
        plexor_ota_reboot_now();
        return _RESMGR_NPARTS(0);
    } else {
        return EINVAL;
    }

    _IO_SET_WRITE_NBYTES(ctp, (int)msg->i.nbytes);
    return _RESMGR_NPARTS(0);
}

static void *resmgr_worker(void *arg)
{
    plexor_resmgr_t *rm = (plexor_resmgr_t *)arg;
    while (!rm->stop) {
        dispatch_context_t *next = dispatch_block(rm->ctp);
        if (!next) {
            if (errno == EINTR) continue;
            break;
        }
        rm->ctp = next;
        dispatch_handler(rm->ctp);
    }
    return NULL;
}

int plexor_resmgr_start(plexor_ota_ctx_t *ota_ctx, plexor_resmgr_t **out_rm)
{
    if (!ota_ctx || !out_rm) {
        errno = EINVAL;
        return -1;
    }

    plexor_resmgr_t *rm = (plexor_resmgr_t *)calloc(1, sizeof(*rm));
    if (!rm) {
        return -1;
    }
    rm->id_status = -1;
    rm->id_ctl = -1;
    g_resmgr_ota_ctx = ota_ctx;

    rm->dpp = dispatch_create();
    if (!rm->dpp) {
        free(rm);
        return -1;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &rm->connect_funcs,
                     _RESMGR_IO_NFUNCS, &rm->io_funcs);
    rm->io_funcs.read = plexor_io_read;
    rm->io_funcs.write = plexor_io_write;

    rm->ocb_funcs.nfuncs = _IOFUNC_NFUNCS;
    rm->ocb_funcs.ocb_calloc = plexor_ocb_calloc;
    rm->ocb_funcs.ocb_free = plexor_ocb_free;
    rm->mount.funcs = &rm->ocb_funcs;

    iofunc_attr_init(&rm->attr_status, S_IFREG | 0444, NULL, NULL);
    rm->attr_status.inode = PLEXOR_INODE_STATUS;
    rm->attr_status.mount = &rm->mount;

    iofunc_attr_init(&rm->attr_ctl, S_IFREG | 0200, NULL, NULL);
    rm->attr_ctl.inode = PLEXOR_INODE_CTL;
    rm->attr_ctl.mount = &rm->mount;

    rm->id_status = resmgr_attach(rm->dpp, &rattr, "/dev/ota/status",
                                  _FTYPE_ANY, 0, &rm->connect_funcs,
                                  &rm->io_funcs, &rm->attr_status);
    if (rm->id_status == -1) {
        dispatch_destroy(rm->dpp);
        free(rm);
        return -1;
    }

    rm->id_ctl = resmgr_attach(rm->dpp, &rattr, "/dev/ota/ctl",
                               _FTYPE_ANY, 0, &rm->connect_funcs,
                               &rm->io_funcs, &rm->attr_ctl);
    if (rm->id_ctl == -1) {
        resmgr_detach(rm->dpp, rm->id_status, _RESMGR_DETACH_ALL);
        dispatch_destroy(rm->dpp);
        free(rm);
        return -1;
    }

    rm->ctp = dispatch_context_alloc(rm->dpp);
    if (!rm->ctp) {
        resmgr_detach(rm->dpp, rm->id_ctl, _RESMGR_DETACH_ALL);
        resmgr_detach(rm->dpp, rm->id_status, _RESMGR_DETACH_ALL);
        dispatch_destroy(rm->dpp);
        free(rm);
        return -1;
    }

    if (pthread_create(&rm->thread, NULL, resmgr_worker, rm) != 0) {
        dispatch_context_free(rm->ctp);
        resmgr_detach(rm->dpp, rm->id_ctl, _RESMGR_DETACH_ALL);
        resmgr_detach(rm->dpp, rm->id_status, _RESMGR_DETACH_ALL);
        dispatch_destroy(rm->dpp);
        free(rm);
        return -1;
    }
    rm->thread_started = 1;
    *out_rm = rm;
    return 0;
}

void plexor_resmgr_stop(plexor_resmgr_t *rm)
{
    if (!rm) return;
    rm->stop = 1;
    if (rm->id_ctl >= 0) {
        (void)resmgr_detach(rm->dpp, rm->id_ctl, _RESMGR_DETACH_ALL);
    }
    if (rm->id_status >= 0) {
        (void)resmgr_detach(rm->dpp, rm->id_status, _RESMGR_DETACH_ALL);
    }
    if (rm->thread_started) {
        (void)pthread_cancel(rm->thread);
        (void)pthread_join(rm->thread, NULL);
    }
    if (rm->ctp) {
        dispatch_context_free(rm->ctp);
    }
    if (rm->dpp) {
        (void)dispatch_destroy(rm->dpp);
    }
    g_resmgr_ota_ctx = NULL;
    free(rm);
}
